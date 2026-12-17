import { listFiles } from "../../glob/list-files"
import { Ignore } from "ignore"
import { RooIgnoreController } from "../../../core/ignore/RooIgnoreController"
import { stat } from "fs/promises"
import * as path from "path"
import { generateNormalizedAbsolutePath, generateRelativeFilePath } from "../shared/get-relative-path"
import { getWorkspacePathForContext } from "../../../utils/path"
import { scannerExtensions } from "../shared/supported-extensions"
import * as vscode from "vscode"
import { CodeBlock, ICodeParser, IEmbedder, IVectorStore, IDirectoryScanner } from "../interfaces"
import { createHash } from "crypto"
import { v5 as uuidv5 } from "uuid"
import pLimit from "p-limit"
import { Mutex } from "async-mutex"
import { CacheManager, PENDING_INDEX_HASH } from "../cache-manager"
import { t } from "../../../i18n"
import {
	QDRANT_CODE_BLOCK_NAMESPACE,
	MAX_FILE_SIZE_BYTES,
	MAX_LIST_FILES_LIMIT_CODE_INDEX,
	BATCH_SEGMENT_THRESHOLD,
	MAX_BATCH_RETRIES,
	INITIAL_RETRY_DELAY_MS,
	PARSING_CONCURRENCY,
	BATCH_PROCESSING_CONCURRENCY,
	MAX_PENDING_BATCHES,
} from "../constants"
import { isPathInIgnoredDirectory } from "../../glob/ignore-utils"
import { TelemetryService } from "@roo-code/telemetry"
import { TelemetryEventName } from "@roo-code/types"
import { sanitizeErrorMessage } from "../shared/validation-helpers"
import { Package } from "../../../shared/package"

type ScannedFile = { path: string; hash: string; blocks: CodeBlock[] }

export class DirectoryScanner implements IDirectoryScanner {
	private readonly batchSegmentThreshold: number

	constructor(
		private readonly embedder: IEmbedder,
		private readonly qdrantClient: IVectorStore,
		private readonly codeParser: ICodeParser,
		private readonly cacheManager: CacheManager,
		private readonly ignoreInstance: Ignore,
		batchSegmentThreshold?: number,
	) {
		// Get the configurable batch size from VSCode settings, fallback to default
		// If not provided in constructor, try to get from VSCode settings
		if (batchSegmentThreshold !== undefined) {
			this.batchSegmentThreshold = batchSegmentThreshold
		} else {
			try {
				this.batchSegmentThreshold = vscode.workspace
					.getConfiguration(Package.name)
					.get<number>("codeIndex.embeddingBatchSize", BATCH_SEGMENT_THRESHOLD)
			} catch {
				// In test environment, vscode.workspace might not be available
				this.batchSegmentThreshold = BATCH_SEGMENT_THRESHOLD
			}
		}
	}

	/**
	 * Recursively scans a directory for code blocks in supported files.
	 * @param directoryPath The directory to scan
	 * @param rooIgnoreController Optional RooIgnoreController instance for filtering
	 * @param context VS Code ExtensionContext for cache storage
	 * @param onError Optional error handler callback
	 * @returns Promise<{codeBlocks: CodeBlock[], stats: {processed: number, skipped: number}}> Array of parsed code blocks and processing stats
	 */
	public async scanDirectory(
		directory: string,
		onError?: (error: Error) => void,
		onBlocksIndexed?: (indexedCount: number) => void,
		onFileParsed?: (fileBlockCount: number) => void,
		signal?: AbortSignal,
	): Promise<{ stats: { processed: number; skipped: number }; totalBlockCount: number }> {
		const directoryPath = directory
		// Capture workspace context at scan start
		const scanWorkspace = getWorkspacePathForContext(directoryPath)

		// Get all files recursively (handles .gitignore automatically)
		const [allPaths, didHitLimit] = await listFiles(directoryPath, true, MAX_LIST_FILES_LIMIT_CODE_INDEX)

		// Filter out directories (marked with trailing '/')
		const filePaths = allPaths.filter((p) => !p.endsWith("/"))

		// Initialize RooIgnoreController if not provided
		const ignoreController = new RooIgnoreController(directoryPath)

		let allowedPaths: string[]
		try {
			await ignoreController.initialize()
			if (ignoreController.hasUnloadedRulesForDirectory(directoryPath)) {
				throw new Error(`Cannot scan ${directoryPath}: could not load .rooignore rules.`)
			}
			allowedPaths = ignoreController.filterPaths(filePaths)
		} finally {
			ignoreController.dispose()
		}

		// Filter by supported extensions, ignore patterns, and excluded directories
		const supportedPaths = allowedPaths.filter((filePath) => {
			const ext = path.extname(filePath).toLowerCase()
			const relativeFilePath = generateRelativeFilePath(filePath, scanWorkspace)

			// Check if file is in an ignored directory using the shared helper
			// Use relative path to avoid matching parent directories outside the workspace
			if (isPathInIgnoredDirectory(relativeFilePath)) {
				return false
			}

			return scannerExtensions.includes(ext) && !this.ignoreInstance.ignores(relativeFilePath)
		})

		// Initialize tracking variables
		const eligibleFiles = new Set(supportedPaths)
		const partialListing = didHitLimit ? new Set(filePaths) : undefined
		let processedCount = 0
		let skippedCount = 0

		const parseLimiter = pLimit(PARSING_CONCURRENCY)
		const batchLimiter = pLimit(BATCH_PROCESSING_CONCURRENCY)
		const mutex = new Mutex()
		const pending = new Set<Promise<void>>()
		let files: ScannedFile[] = []
		let queuedBlocks = 0
		let totalBlockCount = 0
		const enqueue = async (file?: ScannedFile) => {
			await mutex.runExclusive(async () => {
				if (file) {
					files.push(file)
					queuedBlocks += Math.max(1, file.blocks.length)
				}
				if (file && queuedBlocks < this.batchSegmentThreshold) return
				while (!signal?.aborted && pending.size >= MAX_PENDING_BATCHES) await Promise.race(pending)
				if (signal?.aborted || files.length === 0) return
				const batch = files
				files = []
				queuedBlocks = 0
				const writing = batchLimiter(() =>
					this.processBatch(batch, scanWorkspace, signal, onError, onBlocksIndexed),
				)
				pending.add(writing)
				void writing.then(
					() => pending.delete(writing),
					() => {},
				)
			})
		}

		const parses = supportedPaths.map((filePath) =>
			parseLimiter(async () => {
				if (signal?.aborted) return
				let file: ScannedFile
				try {
					const stats = await stat(filePath)
					if (signal?.aborted) return
					if (stats.size > MAX_FILE_SIZE_BYTES) {
						eligibleFiles.delete(filePath)
						skippedCount++
						return
					}
					const content = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(filePath))).toString(
						"utf8",
					)
					if (signal?.aborted) return
					const hash = createHash("sha256").update(content).digest("hex")
					if (this.cacheManager.getHash(filePath) === hash) {
						skippedCount++
						return
					}
					const parsed = await this.codeParser.parseFile(filePath, { content, fileHash: hash })
					if (signal?.aborted) return
					const blocks = parsed.filter((block) => block.content.trim())
					file = { path: filePath, hash, blocks }
				} catch (error) {
					if (signal?.aborted) return
					console.error("Error scanning file:", error)
					const detail = error instanceof Error ? error.message : String(error)
					onError?.(new Error(`Cannot index file ${filePath}: ${detail}`, { cause: error }))
					return
				}
				totalBlockCount += file.blocks.length
				onFileParsed?.(file.blocks.length)
				processedCount++
				await enqueue(file)
			}),
		)
		// Even a rejected callback must wait for every parser and dispatched write to settle.
		const parsed = await Promise.allSettled(parses)
		const dispatch = parsed.every((result) => result.status === "fulfilled") ? [enqueue()] : []
		const finalBatch = await Promise.allSettled(dispatch)
		const written = await Promise.allSettled(pending)
		for (const result of [...parsed, ...finalBatch, ...written]) {
			if (result.status === "rejected") throw result.reason
		}

		// Handle deleted files
		const oldHashes = this.cacheManager.getAllHashes()
		for (const cachedFilePath of Object.keys(oldHashes)) {
			if (signal?.aborted) break
			// A capped listing only proves exclusions for paths it saw.
			if (!eligibleFiles.has(cachedFilePath) && (!partialListing || partialListing.has(cachedFilePath))) {
				// File was deleted or is no longer supported/indexed
				if (this.qdrantClient) {
					try {
						await this.qdrantClient.deletePointsByFilePath(cachedFilePath)
						await this.cacheManager.deleteHash(cachedFilePath)
					} catch (error) {
						const errorMessage = error instanceof Error ? error.message : String(error)

						console.error(
							`[DirectoryScanner] Failed to delete points for ${cachedFilePath} in workspace ${scanWorkspace}:`,
							error,
						)

						TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
							error: sanitizeErrorMessage(errorMessage),
							stack: error instanceof Error ? sanitizeErrorMessage(error.stack || "") : undefined,
							location: "scanDirectory:deleteRemovedFiles",
						})

						if (onError) {
							// Report error to error handler
							onError(
								error instanceof Error
									? new Error(
											`${error.message} (Workspace: ${scanWorkspace}, File: ${cachedFilePath})`,
										)
									: new Error(
											t("embeddings:scanner.unknownErrorDeletingPoints", {
												filePath: cachedFilePath,
											}) + ` (Workspace: ${scanWorkspace})`,
										),
							)
						}
						// Log error and continue processing instead of re-throwing
						console.error(`Failed to delete points for removed file: ${cachedFilePath}`, error)
					}
				}
			}
		}

		return {
			stats: {
				processed: processedCount,
				skipped: skippedCount,
			},
			totalBlockCount,
		}
	}

	private async processBatch(
		files: ScannedFile[],
		workspace: string,
		signal?: AbortSignal,
		onError?: (error: Error) => void,
		onBlocksIndexed?: (indexedCount: number) => void,
	): Promise<void> {
		if (!this.embedder || !this.qdrantClient) {
			if (!signal?.aborted) for (const file of files) this.cacheManager.updateHash(file.path, file.hash)
			return
		}
		const blocks = files.flatMap((file) => file.blocks)
		for (let attempt = 1; attempt <= MAX_BATCH_RETRIES && !signal?.aborted; attempt++) {
			try {
				const previous = files.filter((file) => this.cacheManager.getHash(file.path) !== undefined)
				for (const file of files) this.cacheManager.updateHash(file.path, PENDING_INDEX_HASH)
				if (previous.length)
					await this.qdrantClient.deletePointsByMultipleFilePaths(previous.map((file) => file.path))
				for (let start = 0; start < blocks.length; start += this.batchSegmentThreshold) {
					if (signal?.aborted) return
					const chunk = blocks.slice(start, start + this.batchSegmentThreshold)
					const { embeddings } = await this.embedder.createEmbeddings(
						chunk.map((block) => block.content.trim()),
					)
					if (signal?.aborted) return
					await this.qdrantClient.upsertPoints(
						chunk.map((block, index) => ({
							id: uuidv5(block.segmentHash, QDRANT_CODE_BLOCK_NAMESPACE),
							vector: embeddings[index],
							payload: {
								filePath: generateRelativeFilePath(
									generateNormalizedAbsolutePath(block.file_path, workspace),
									workspace,
								),
								codeChunk: block.content,
								startLine: block.start_line,
								endLine: block.end_line,
								segmentHash: block.segmentHash,
							},
						})),
					)
				}
			} catch (error) {
				if (signal?.aborted) return
				console.error(`Error indexing batch (attempt ${attempt}):`, error)
				if (attempt < MAX_BATCH_RETRIES) {
					await new Promise<void>((resolve) =>
						setTimeout(resolve, INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1)),
					)
					continue
				}
				onError?.(error instanceof Error ? error : new Error(String(error)))
				return
			}
			for (const file of files) this.cacheManager.updateHash(file.path, file.hash)
			if (blocks.length) onBlocksIndexed?.(blocks.length)
			return
		}
	}
}
