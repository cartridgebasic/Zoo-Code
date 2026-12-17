import type { Mock } from "vitest"
import * as vscode from "vscode"
import { createHash } from "crypto"
import { deferred } from "../../../test-utils/deferred"
import { CacheManager } from "../cache-manager"

import { clearAllMocks } from "../../../test-utils/reset"

// Mock safeWriteJson utility
vitest.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: vitest.fn().mockResolvedValue(undefined),
}))

// Import the mocked version
import { safeWriteJson } from "../../../utils/safeWriteJson"

// Mock vscode
vitest.mock("vscode", () => ({
	Uri: {
		joinPath: vitest.fn(),
	},
	workspace: {
		fs: {
			readFile: vitest.fn(),
			writeFile: vitest.fn(),
			delete: vitest.fn(),
		},
	},
}))

// Mock TelemetryService
vitest.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureEvent: vitest.fn(),
		},
	},
}))

describe("CacheManager", () => {
	let mockContext: vscode.ExtensionContext
	let mockWorkspacePath: string
	let mockCachePath: vscode.Uri
	let cacheManager: CacheManager

	beforeEach(() => {
		// Reset all mocks
		clearAllMocks()
		vi.useFakeTimers()
		vi.mocked(safeWriteJson).mockReset().mockResolvedValue(undefined)

		// Mock context
		mockWorkspacePath = "/mock/workspace"
		mockCachePath = { fsPath: "/mock/storage/cache.json" } as vscode.Uri
		mockContext = {
			globalStorageUri: { fsPath: "/mock/storage" } as vscode.Uri,
		} as vscode.ExtensionContext

		// Mock Uri.joinPath
		;(vscode.Uri.joinPath as Mock).mockReturnValue(mockCachePath)

		// Create cache manager instance
		cacheManager = new CacheManager(mockContext, mockWorkspacePath)
	})

	afterEach(() => vi.useRealTimers())

	describe("constructor", () => {
		it("should correctly set up cachePath using Uri.joinPath and crypto.createHash", () => {
			const expectedHash = createHash("sha256").update(mockWorkspacePath).digest("hex")

			expect(vscode.Uri.joinPath).toHaveBeenCalledWith(
				mockContext.globalStorageUri,
				`roo-index-cache-${expectedHash}.json`,
			)
		})
	})

	describe("initialize", () => {
		it("should load existing cache file successfully", async () => {
			const mockCache = { "file1.ts": "hash1", "file2.ts": "hash2" }
			const mockBuffer = Buffer.from(JSON.stringify(mockCache))
			;(vscode.workspace.fs.readFile as Mock).mockResolvedValue(mockBuffer)

			await cacheManager.initialize()

			expect(vscode.workspace.fs.readFile).toHaveBeenCalledWith(mockCachePath)
			expect(cacheManager.getAllHashes()).toEqual(mockCache)
		})

		it("should handle missing cache file by creating empty cache", async () => {
			;(vscode.workspace.fs.readFile as Mock).mockRejectedValue(new Error("File not found"))

			await cacheManager.initialize()

			expect(cacheManager.getAllHashes()).toEqual({})
		})
	})

	describe("hash management", () => {
		it("should update hash and trigger save", async () => {
			const filePath = "test.ts"
			const hash = "testhash"

			cacheManager.updateHash(filePath, hash)

			expect(cacheManager.getHash(filePath)).toBe(hash)
			expect(safeWriteJson).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(1500)
			expect(safeWriteJson).toHaveBeenCalledExactlyOnceWith(mockCachePath.fsPath, { [filePath]: hash })
		})

		it("should delete hash and trigger save", async () => {
			const filePath = "test.ts"
			const hash = "testhash"

			cacheManager.updateHash(filePath, hash)
			cacheManager.deleteHash(filePath)

			expect(cacheManager.getHash(filePath)).toBeUndefined()
			await vi.advanceTimersByTimeAsync(1500)
			expect(safeWriteJson).toHaveBeenCalledExactlyOnceWith(mockCachePath.fsPath, {})
		})

		it("should return shallow copy of hashes", () => {
			const filePath = "test.ts"
			const hash = "testhash"

			cacheManager.updateHash(filePath, hash)
			const hashes = cacheManager.getAllHashes()

			// Modify the returned object
			hashes[filePath] = "modified"

			// Original should remain unchanged
			expect(cacheManager.getHash(filePath)).toBe(hash)
		})
	})

	describe("saving", () => {
		it("should save cache to disk with correct data", async () => {
			const filePath = "test.ts"
			const hash = "testhash"

			cacheManager.updateHash(filePath, hash)

			await vi.advanceTimersByTimeAsync(1500)
			expect(safeWriteJson).toHaveBeenCalledWith(mockCachePath.fsPath, expect.any(Object))

			// Verify the saved data
			const savedData = (safeWriteJson as Mock).mock.calls[0][1]
			expect(savedData).toEqual({ [filePath]: hash })
		})

		it("should handle save errors gracefully", async () => {
			const consoleErrorSpy = vitest.spyOn(console, "error").mockImplementation(function () {})
			;(safeWriteJson as Mock).mockRejectedValue(new Error("Save failed"))

			cacheManager.updateHash("test.ts", "hash")

			// Wait for any pending promises
			await vi.advanceTimersByTimeAsync(1500)

			expect(consoleErrorSpy).toHaveBeenCalledWith("Failed to save index cache:", expect.any(Error))

			consoleErrorSpy.mockRestore()
		})
	})

	describe("clearCacheFile", () => {
		it("should clear cache file and reset state", async () => {
			cacheManager.updateHash("test.ts", "hash")

			// Reset the mock to ensure safeWriteJson succeeds for clearCacheFile
			;(safeWriteJson as Mock).mockClear()
			;(safeWriteJson as Mock).mockResolvedValue(undefined)

			await cacheManager.clearCacheFile()

			expect(safeWriteJson).toHaveBeenCalledWith(mockCachePath.fsPath, {})
			expect(cacheManager.getAllHashes()).toEqual({})
		})

		it("waits for a prior save before persisting the reset", async () => {
			const save = deferred<void>()
			vi.mocked(safeWriteJson).mockReturnValueOnce(save.promise)
			cacheManager.updateHash("test.ts", "stale")
			await vi.advanceTimersByTimeAsync(1500)
			const clear = cacheManager.clearCacheFile()
			expect(safeWriteJson).toHaveBeenCalledExactlyOnceWith(mockCachePath.fsPath, { "test.ts": "stale" })
			save.resolve()
			await clear
			expect(safeWriteJson).toHaveBeenNthCalledWith(2, mockCachePath.fsPath, {})
		})

		it("invalidates stale hashes and reports disk failure so clear can be retried", async () => {
			vi.mocked(safeWriteJson).mockRejectedValueOnce(new Error("Save failed")).mockResolvedValueOnce(undefined)
			cacheManager.updateHash("test.ts", "obsolete hash")
			await expect(cacheManager.clearCacheFile()).rejects.toThrow("Save failed")
			expect(cacheManager.getAllHashes()).toEqual({})
			await expect(cacheManager.clearCacheFile()).resolves.toBeUndefined()
			expect(safeWriteJson).toHaveBeenLastCalledWith(mockCachePath.fsPath, {})
		})
	})
})
