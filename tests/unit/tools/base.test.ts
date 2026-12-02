import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { BaseTool } from '../../../src/tools/base.js';
import { CacheManager } from '../../../src/cache/CacheManager.js';
import { OmniAutomation } from '../../../src/omnifocus/OmniAutomation.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { ScriptErrorType } from '../../../src/utils/error-taxonomy.js';
import { OmniFocusReadTool } from '../../../src/tools/unified/OmniFocusReadTool.js';
import { OmniFocusWriteTool } from '../../../src/tools/unified/OmniFocusWriteTool.js';
import { OmniFocusAnalyzeTool } from '../../../src/tools/unified/OmniFocusAnalyzeTool.js';
import { SystemTool } from '../../../src/tools/system/SystemTool.js';
import { StandardResponseV2 } from '../../../src/utils/response-format.js';
import * as fs from 'fs';
import * as os from 'os';

/**
 * Narrowed view of the error details that the Enhanced Error Categorization
 * tests assert on.  Matches what handleErrorV2 populates at runtime.
 */
type TestErrorDetails = {
  errorType?: string;
  severity?: string;
  recoverable?: boolean;
  actionable?: string;
  recovery?: string;
  originalError?: Error & { message: string };
  context?: unknown;
};

/**
 * Typed McpError.data for the throwMcpError tests.
 */
type McpErrorData = {
  validation_errors?: unknown;
  code?: string;
  script?: string;
  stderr?: string;
};

// Mock dependencies
vi.mock('../../../src/omnifocus/OmniAutomation');
vi.mock('../../../src/cache/CacheManager');
vi.mock('fs');
vi.mock('os');

// Create a concrete test implementation
class TestTool extends BaseTool<z.ZodObject<any>> {
  name = 'test-tool';
  description = 'A test tool for testing BaseTool';
  meta = undefined;

  schema = z.object({
    stringParam: z.string(),
    numberParam: z.number().optional(),
    booleanParam: z.boolean().optional(),
    arrayParam: z.array(z.string()).optional(),
    nestedParam: z
      .object({
        innerField: z.string(),
      })
      .optional(),
  });

  override get inputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        stringParam: { type: 'string' },
        numberParam: { type: 'number' },
        booleanParam: { type: 'boolean' },
        arrayParam: { type: 'array', items: { type: 'string' } },
        nestedParam: {
          type: 'object',
          properties: { innerField: { type: 'string' } },
          required: ['innerField'],
        },
      },
      required: ['stringParam'],
    };
  }

  protected async executeValidated(args: z.infer<typeof this.schema>): Promise<any> {
    return { success: true, data: args };
  }
}

// Test tool that throws errors
class ErrorTestTool extends BaseTool<
  z.ZodObject<any>,
  StandardResponseV2<unknown> & {
    error?: { code: string; message: string; suggestion?: string; details?: TestErrorDetails };
  }
> {
  name = 'error-test-tool';
  description = 'A test tool that throws errors';
  meta = undefined;

  schema = z.object({
    errorType: z.enum(['permission', 'timeout', 'not-running', 'omni-automation', 'generic']),
  });

  override get inputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        errorType: {
          type: 'string',
          enum: ['permission', 'timeout', 'not-running', 'omni-automation', 'generic'],
        },
      },
      required: ['errorType'],
    };
  }

  protected async executeValidated(args: z.infer<typeof this.schema>): Promise<any> {
    switch (args.errorType) {
      case 'permission':
        throw new Error('Error: -1743 - Not allowed to send Apple events');
      case 'timeout':
        throw new Error('Script execution timed out after 60 seconds');
      case 'not-running':
        throw new Error('OmniFocus is not running');
      case 'omni-automation': {
        const error = new Error('Script failed');
        error.name = 'OmniAutomationError';
        (error as any).details = { script: 'test script', stderr: 'test stderr' };
        throw error;
      }
      case 'generic':
      default:
        throw new Error('Generic error for testing');
    }
  }
}

describe('BaseTool', () => {
  let mockCache: CacheManager;
  let testTool: TestTool;
  let errorTestTool: ErrorTestTool;

  // --- OMN-77: keep the whole existing suite running with the failure-log gate OFF.
  //     Vitest sets NODE_ENV=test, which would otherwise suppress writes and
  //     break the existing fs.writeFileSync/mkdirSync assertions.
  //     ORDERING CONTRACT: this block MUST stay above the `vi.clearAllMocks()`
  //     beforeEach below — Vitest runs beforeEach hooks in registration order,
  //     and neutralization must set env before any test body runs. Do not reorder.
  let __omn77SavedNodeEnv: string | undefined;
  let __omn77SavedFlag: string | undefined;
  beforeEach(() => {
    __omn77SavedNodeEnv = process.env.NODE_ENV;
    __omn77SavedFlag = process.env.OMNIFOCUS_MCP_DISABLE_FAILURE_LOG;
    process.env.NODE_ENV = 'production';
    delete process.env.OMNIFOCUS_MCP_DISABLE_FAILURE_LOG;
  });
  afterEach(() => {
    if (__omn77SavedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = __omn77SavedNodeEnv;
    if (__omn77SavedFlag === undefined) delete process.env.OMNIFOCUS_MCP_DISABLE_FAILURE_LOG;
    else process.env.OMNIFOCUS_MCP_DISABLE_FAILURE_LOG = __omn77SavedFlag;
  });

  beforeEach(() => {
    vi.clearAllMocks();

    // Setup cache mock
    mockCache = new CacheManager();

    // Setup file system mocks
    vi.mocked(os.homedir).mockReturnValue('/home/test');
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.mkdirSync).mockImplementation(() => undefined);
    vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);

    // Create test instances
    testTool = new TestTool(mockCache);
    errorTestTool = new ErrorTestTool(mockCache);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('constructor', () => {
    it('should initialize with cache manager', () => {
      expect(testTool).toBeInstanceOf(BaseTool);
      expect(testTool['cache']).toBe(mockCache);
    });

    it('should create OmniAutomation instance', () => {
      expect(testTool['omniAutomation']).toBeInstanceOf(OmniAutomation);
    });

    it('should create logger with correct name', () => {
      expect(testTool['logger']).toBeDefined();
      // Logger doesn't have a public prefix property, but we can verify it exists
      expect(testTool['logger']).toHaveProperty('debug');
      expect(testTool['logger']).toHaveProperty('info');
      expect(testTool['logger']).toHaveProperty('warn');
      expect(testTool['logger']).toHaveProperty('error');
    });
  });

  describe('properties', () => {
    it('should have required properties', () => {
      expect(testTool.name).toBe('test-tool');
      expect(testTool.description).toBe('A test tool for testing BaseTool');
      expect(testTool.schema).toBeDefined();
    });
  });

  describe('execJson', () => {
    it('should pass schema to executeJson and return its result untouched (OMN-139)', async () => {
      const schema = z.object({ tasks: z.array(z.unknown()) });
      const successResult = { success: true as const, data: { tasks: [] } };

      const fakeAutomation = {
        executeJson: vi.fn().mockResolvedValue(successResult),
      } as unknown as OmniAutomation;

      testTool.omniAutomation = fakeAutomation;

      const result = await (testTool as any).execJson('script', schema);

      // Result must be the exact object returned by executeJson — not re-wrapped
      expect(result).toBe(successResult);
      // executeJson must have been called with BOTH args (schema as 2nd arg)
      expect(fakeAutomation.executeJson).toHaveBeenCalledWith('script', schema);
    });

    it('schema path passes through {success:true,data:{error:true}} AS-IS (OMN-139)', async () => {
      // executeJson is total: execJson returns the result untouched, no secondary sniffing.
      const ambiguousData = { error: true, message: 'x' };
      const successResult = { success: true as const, data: ambiguousData };
      const schema = z.object({ tasks: z.array(z.unknown()) });

      const fakeAutomation = {
        executeJson: vi.fn().mockResolvedValue(successResult),
      } as unknown as OmniAutomation;

      testTool.omniAutomation = fakeAutomation;
      const result = await (testTool as any).execJson('script', schema);
      // Schema path: returned as-is, success preserved — no legacy sniffing
      expect(result).toBe(successResult);
      expect(result.success).toBe(true);
    });

    it('should return fail-closed ScriptError from executeJson untouched when schema provided (OMN-139)', async () => {
      const schema = z.object({ tasks: z.array(z.unknown()) });
      const failResult = {
        success: false as const,
        error: 'Unrecognized script output shape',
        context: 'Unrecognized script output shape',
      };

      const fakeAutomation = {
        executeJson: vi.fn().mockResolvedValue(failResult),
      } as unknown as OmniAutomation;

      testTool.omniAutomation = fakeAutomation;

      const result = await (testTool as any).execJson('script', schema);

      // Fail-closed result must be returned as-is, not re-wrapped or sniffed
      expect(result).toBe(failResult);
      expect(result.success).toBe(false);
      expect(fakeAutomation.executeJson).toHaveBeenCalledWith('script', schema);
    });
  });

  describe('inputSchema', () => {
    it('should return hand-crafted schema from TestTool override', () => {
      const jsonSchema = testTool.inputSchema;

      expect(jsonSchema).toMatchObject({
        type: 'object',
        properties: {
          stringParam: { type: 'string' },
          numberParam: { type: 'number' },
          booleanParam: { type: 'boolean' },
          arrayParam: {
            type: 'array',
            items: { type: 'string' },
          },
          nestedParam: {
            type: 'object',
            properties: {
              innerField: { type: 'string' },
            },
            required: ['innerField'],
          },
        },
        required: ['stringParam'],
      });
    });

    it('should throw if a subclass does not override inputSchema', () => {
      class NoSchemaTool extends BaseTool {
        name = 'no-schema-tool';
        description = 'Missing inputSchema override';
        schema = z.object({ x: z.string() });
        meta = undefined;

        protected async executeValidated(args: any): Promise<any> {
          return { data: args };
        }
      }

      const tool = new NoSchemaTool(mockCache);
      expect(() => tool.inputSchema).toThrow('must override inputSchema');
    });
  });

  describe('execute', () => {
    it('should validate and execute with valid arguments', async () => {
      const args = {
        stringParam: 'test',
        numberParam: 42,
        booleanParam: true,
      };

      const result = await testTool.execute(args);

      expect(result).toEqual({
        success: true,
        data: args,
      });
    });

    it('should handle missing required parameters', async () => {
      const args = {
        numberParam: 42,
      };

      await expect(testTool.execute(args)).rejects.toThrow(McpError);

      try {
        await testTool.execute(args);
      } catch (error) {
        expect(error).toBeInstanceOf(McpError);
        expect((error as McpError).code).toBe(ErrorCode.InvalidParams);
        expect((error as McpError).message).toContain('Invalid parameters');
        expect((error as McpError).message).toContain('stringParam');
      }
    });

    it('should handle invalid parameter types', async () => {
      const args = {
        stringParam: 123, // Should be string
        numberParam: 'not a number', // Should be number
      };

      await expect(testTool.execute(args)).rejects.toThrow(McpError);

      try {
        await testTool.execute(args);
      } catch (error) {
        expect(error).toBeInstanceOf(McpError);
        expect((error as McpError).code).toBe(ErrorCode.InvalidParams);
        expect(((error as McpError).data as McpErrorData)?.validation_errors).toBeDefined();
      }
    });

    it('should log validation failures', async () => {
      const args = { invalidParam: 'test' };

      try {
        await testTool.execute(args);
      } catch {
        // Expected to throw
      }

      // Check that logging was attempted
      expect(fs.mkdirSync).toHaveBeenCalledWith(
        expect.stringContaining('tool-failures'),
        expect.objectContaining({ recursive: true }),
      );

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('failures-'),
        expect.stringContaining('VALIDATION_ERROR'),
        expect.objectContaining({ flag: 'a' }),
      );
    });

    it('should handle nested object validation', async () => {
      const args = {
        stringParam: 'test',
        nestedParam: {
          innerField: 'nested value',
        },
      };

      const result = await testTool.execute(args);

      expect(result).toEqual({
        success: true,
        data: args,
      });
    });

    it('should handle array validation', async () => {
      const args = {
        stringParam: 'test',
        arrayParam: ['item1', 'item2', 'item3'],
      };

      const result = await testTool.execute(args);

      expect(result).toEqual({
        success: true,
        data: args,
      });
    });
  });

  describe('handleError', () => {
    it('should handle permission errors', async () => {
      const result = await errorTestTool.execute({ errorType: 'permission' });

      expect(result).toMatchObject({
        success: false,
        data: expect.anything(), // V2 format returns {} instead of null
        error: {
          code: 'PERMISSION_DENIED',
          message: expect.stringContaining('Permission denied'),
        },
      });
    });

    it('should handle timeout errors', async () => {
      const result = await errorTestTool.execute({ errorType: 'timeout' });

      expect(result).toMatchObject({
        success: false,
        error: {
          code: 'SCRIPT_TIMEOUT',
          message: expect.stringContaining('timed out'),
        },
      });
    });

    it('should handle OmniFocus not running errors', async () => {
      const result = await errorTestTool.execute({ errorType: 'not-running' });

      expect(result).toMatchObject({
        success: false,
        error: {
          code: 'OMNIFOCUS_NOT_RUNNING',
          message: expect.stringContaining('OmniFocus is not running'),
        },
      });
    });

    it('should handle OmniAutomation errors', async () => {
      const result = await errorTestTool.execute({ errorType: 'omni-automation' });

      expect(result).toMatchObject({
        success: false,
        error: {
          code: 'OMNIFOCUS_ERROR',
          message: expect.stringContaining('Script failed'),
          details: expect.objectContaining({
            script: 'test script',
            stderr: 'test stderr',
          }),
        },
      });
    });

    it('should handle generic errors', async () => {
      const result = await errorTestTool.execute({ errorType: 'generic' });

      expect(result).toMatchObject({
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: expect.stringContaining('Generic error for testing'),
        },
      });
    });

    it('should log execution failures', async () => {
      await errorTestTool.execute({ errorType: 'generic' });

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('failures-'),
        expect.stringContaining('EXECUTION_ERROR'),
        expect.objectContaining({ flag: 'a' }),
      );
    });
  });

  describe('throwMcpError', () => {
    class ThrowingTool extends BaseTool {
      name = 'throwing-tool';
      description = 'Test throwMcpError method';
      meta = undefined;
      schema = z.object({
        errorType: z.string(),
        shouldThrow: z.boolean().optional(),
      });

      override get inputSchema(): Record<string, unknown> {
        return {
          type: 'object',
          properties: {
            errorType: { type: 'string' },
            shouldThrow: { type: 'boolean' },
          },
          required: ['errorType'],
        };
      }

      protected async executeValidated(args: any): Promise<any> {
        // Only use throwMcpError if shouldThrow is true
        // Otherwise, use the default error handling which returns a response
        if (args.shouldThrow) {
          if (args.errorType === 'permission') {
            this.throwMcpError(new Error('Error: -1743'));
          } else if (args.errorType === 'omni') {
            const error = new Error('OmniAutomation error');
            error.name = 'OmniAutomationError';
            (error as any).details = { script: 'script', stderr: 'stderr' };
            this.throwMcpError(error);
          } else {
            this.throwMcpError(new Error('Generic error'));
          }
        } else {
          // Trigger normal error handling that returns a response
          if (args.errorType === 'permission') {
            throw new Error('Error: -1743');
          } else if (args.errorType === 'omni') {
            const error = new Error('OmniAutomation error');
            error.name = 'OmniAutomationError';
            (error as any).script = 'script';
            (error as any).stderr = 'stderr';
            throw error;
          } else {
            throw new Error('Generic error');
          }
        }
      }
    }

    it('should throw McpError for permission errors', async () => {
      const tool = new ThrowingTool(mockCache);

      await expect(tool.execute({ errorType: 'permission', shouldThrow: true })).rejects.toThrow(McpError);

      try {
        await tool.execute({ errorType: 'permission', shouldThrow: true });
      } catch (error) {
        expect(error).toBeInstanceOf(McpError);
        expect((error as McpError).code).toBe(ErrorCode.InternalError);
        expect((error as McpError).message).toContain('Not authorized');
        expect(((error as McpError).data as McpErrorData)?.code).toBe('PERMISSION_DENIED');
      }
    });

    it('should throw McpError for OmniAutomation errors', async () => {
      const tool = new ThrowingTool(mockCache);

      await expect(tool.execute({ errorType: 'omni', shouldThrow: true })).rejects.toThrow(McpError);

      try {
        await tool.execute({ errorType: 'omni', shouldThrow: true });
      } catch (error) {
        expect(error).toBeInstanceOf(McpError);
        // OMN-404 (decision a): the script never rides on error data; stderr does.
        expect('script' in ((error as McpError).data as object)).toBe(false);
        expect(((error as McpError).data as McpErrorData)?.stderr).toBe('stderr');
      }
    });

    it('should throw McpError for generic errors', async () => {
      const tool = new ThrowingTool(mockCache);

      await expect(tool.execute({ errorType: 'generic', shouldThrow: true })).rejects.toThrow(McpError);

      try {
        await tool.execute({ errorType: 'generic', shouldThrow: true });
      } catch (error) {
        expect(error).toBeInstanceOf(McpError);
        expect((error as McpError).code).toBe(ErrorCode.InternalError);
        expect((error as McpError).message).toContain('Generic error');
      }
    });
  });

  describe('hand-crafted inputSchema for production tools', () => {
    it('should use minimal hand-crafted inputSchema for OmniFocusReadTool', () => {
      const readTool = new OmniFocusReadTool(mockCache);
      const jsonSchema = readTool.inputSchema;

      // The top-level schema should have a 'query' property
      const topProps = jsonSchema.properties as Record<string, unknown>;
      expect(topProps).toBeDefined();
      expect(topProps.query).toBeDefined();

      // query should be a flat object (NOT a oneOf with 6 branches)
      const querySchema = topProps.query as Record<string, unknown>;
      expect(querySchema.type).toBe('object');
      expect(querySchema.oneOf).toBeUndefined();

      // query.type should be an enum with all 6 query types
      const queryProps = querySchema.properties as Record<string, Record<string, unknown>>;
      expect(queryProps.type.enum).toEqual(['tasks', 'projects', 'tags', 'perspectives', 'folders']);

      // filters should be a loose { type: "object" } — no recursive AND/OR/NOT expansion
      expect(queryProps.filters).toEqual({ type: 'object' });

      // Schema should be small — under 3KB pretty-printed (was 3.2 MB before)
      const schemaSize = JSON.stringify(jsonSchema, null, 2).length;
      expect(schemaSize).toBeLessThan(3000);
    });

    it('should use minimal hand-crafted inputSchema for SystemTool', () => {
      const systemTool = new SystemTool(mockCache);
      const jsonSchema = systemTool.inputSchema;

      expect(jsonSchema).toMatchObject({
        type: 'object',
        properties: {
          operation: {
            type: 'string',
            enum: ['version', 'diagnostics', 'metrics', 'cache'],
          },
          testScript: { type: 'string' },
          metricsType: {
            type: 'string',
            enum: ['summary', 'detailed'],
          },
          cacheAction: {
            type: 'string',
            enum: ['stats', 'clear'],
          },
        },
      });

      // Schema should be compact
      const schemaSize = JSON.stringify(jsonSchema).length;
      expect(schemaSize).toBeLessThan(1000);
    });
  });

  describe('error logging', () => {
    it('should create logs directory if it does not exist', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      await testTool.execute({ invalidParam: 'test' }).catch(() => {});

      expect(fs.mkdirSync).toHaveBeenCalledWith('/home/test/.omnifocus-mcp/tool-failures', { recursive: true });
    });

    it('should not create logs directory if it exists', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);

      await testTool.execute({ invalidParam: 'test' }).catch(() => {});

      expect(fs.mkdirSync).not.toHaveBeenCalled();
    });

    it('should handle logging failures gracefully', async () => {
      vi.mocked(fs.writeFileSync).mockImplementation(() => {
        throw new Error('Write failed');
      });

      // Should not throw even if logging fails
      await expect(testTool.execute({ invalidParam: 'test' })).rejects.toThrow(McpError);
    });

    it('should log with correct timestamp format', async () => {
      const mockDate = new Date('2025-08-25T10:00:00.000Z');
      vi.spyOn(global, 'Date').mockImplementation(() => mockDate as any);

      await testTool.execute({ invalidParam: 'test' }).catch(() => {});

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining('failures-2025-08-25.jsonl'),
        expect.stringContaining('2025-08-25T10:00:00.000Z'),
        expect.any(Object),
      );
    });
  });

  describe('Enhanced Error Categorization', () => {
    it('should categorize permission denied errors', async () => {
      const result = await errorTestTool.execute({ errorType: 'permission' });

      expect(result.error?.details?.errorType).toBe(ScriptErrorType.PERMISSION_DENIED);
      expect(result.error?.details?.severity).toBe('critical');
      expect(result.error?.details?.recoverable).toBe(true);
      expect(result.error?.details?.actionable).toBe('Grant automation permissions in System Settings');
      expect(result.error?.details?.recovery).toContain('You may see a permission dialog - click "OK" to grant access');
    });

    it('should categorize timeout errors', async () => {
      const result = await errorTestTool.execute({ errorType: 'timeout' });

      expect(result.error?.details?.errorType).toBe(ScriptErrorType.SCRIPT_TIMEOUT);
      expect(result.error?.details?.severity).toBe('medium');
      expect(result.error?.details?.recoverable).toBe(true);
      expect(result.error?.details?.actionable).toBe(
        'Reduce query scope or enable skipAnalysis for better performance',
      );
      expect(result.error?.details?.recovery).toContain(
        'Try reducing the amount of data requested (use limit parameter)',
      );
    });

    it('should categorize OmniFocus not running errors', async () => {
      const result = await errorTestTool.execute({ errorType: 'not-running' });

      expect(result.error?.details?.errorType).toBe(ScriptErrorType.OMNIFOCUS_NOT_RUNNING);
      expect(result.error?.details?.severity).toBe('critical');
      expect(result.error?.details?.recoverable).toBe(true);
      expect(result.error?.details?.actionable).toBe("Launch OmniFocus and ensure it's fully loaded");
      expect(result.error?.details?.recovery).toContain('Open OmniFocus from your Applications folder or Dock');
    });

    it('should categorize OmniAutomation errors', async () => {
      const result = await errorTestTool.execute({ errorType: 'omni-automation' });

      expect(result.error?.details?.errorType).toBe(ScriptErrorType.OMNIFOCUS_ERROR);
      expect(result.error?.details?.severity).toBe('high');
      expect(result.error?.details?.recoverable).toBe(true);
      expect(result.error?.details?.actionable).toBe('Clear OmniFocus dialogs and ensure app is responsive');
      expect(result.error?.details?.recovery).toContain('Check that OmniFocus is not showing any dialogs');
    });

    it('should categorize generic errors as internal errors', async () => {
      const result = await errorTestTool.execute({ errorType: 'generic' });

      expect(result.error?.details?.errorType).toBe(ScriptErrorType.INTERNAL_ERROR);
      expect(result.error?.details?.severity).toBe('high');
      expect(result.error?.details?.recoverable).toBe(false);
      expect(result.error?.details?.actionable).toBe('Retry operation and verify system state');
      expect(result.error?.details?.recovery).toContain('Try the operation again');
    });

    it('should include formatted error message', async () => {
      const result = await errorTestTool.execute({ errorType: 'permission' });

      // V2 format puts formatted message in suggestion field, not details.formatted
      expect(result.error?.suggestion).toBeDefined();
      expect(typeof result.error?.suggestion).toBe('string');
      const suggestion = result.error?.suggestion as string;
      expect(suggestion).toContain('Permission denied');
      expect(suggestion).toContain('Quick fix');
      expect(suggestion).toContain('How to resolve');

      // Details should have the individual categorization fields
      expect(result.error?.details?.errorType).toBeDefined();
      expect(result.error?.details?.severity).toBeDefined();
      expect(result.error?.details?.recoverable).toBeDefined();
      expect(result.error?.details?.actionable).toBeDefined();
      expect(result.error?.details?.recovery).toBeDefined();
    });

    it('should log error with categorization information', async () => {
      const writeFileSyncSpy = vi.mocked(fs.writeFileSync);

      await errorTestTool.execute({ errorType: 'timeout' });

      expect(writeFileSyncSpy).toHaveBeenCalled();
      const logCall = writeFileSyncSpy.mock.calls.find(
        (call) => typeof call[1] === 'string' && call[1].includes('categorization'),
      );

      expect(logCall).toBeTruthy();
      if (logCall) {
        const logEntry = JSON.parse(logCall[1] as string);
        expect(logEntry.categorization).toMatchObject({
          errorType: ScriptErrorType.SCRIPT_TIMEOUT,
          severity: 'medium',
          recoverable: true,
          actionable: 'Reduce query scope or enable skipAnalysis for better performance',
        });
      }
    });

    it('should preserve original error in categorized response', async () => {
      const result = await errorTestTool.execute({ errorType: 'generic' });

      expect(result.error?.details?.originalError).toBeInstanceOf(Error);
      expect(result.error?.details?.originalError?.message).toContain('Generic error for testing');
    });

    it('should include context in categorized errors', async () => {
      // The error test tool doesn't provide context, but we can test that context is preserved
      const result = await errorTestTool.execute({ errorType: 'permission' });

      // Context should be included in the error details (even if empty)
      expect('context' in (result.error?.details || {})).toBe(true);
    });
  });

  describe('OMN-77 failure-log gate', () => {
    it('suppresses the write and emits an info breadcrumb when NODE_ENV=test', async () => {
      process.env.NODE_ENV = 'test';
      delete process.env.OMNIFOCUS_MCP_DISABLE_FAILURE_LOG;

      const tool = new ErrorTestTool(mockCache);
      const infoSpy = vi.spyOn((tool as any).logger, 'info');
      const writeSpy = vi.mocked(fs.writeFileSync);
      writeSpy.mockClear();

      await tool.execute({ errorType: 'timeout' });

      expect(writeSpy).not.toHaveBeenCalled();
      expect(fs.mkdirSync).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('failure-log suppressed (reason=node-env-test)'));
    });

    it('suppresses via the explicit disable flag with reason=disabled-flag', async () => {
      process.env.NODE_ENV = 'production';
      process.env.OMNIFOCUS_MCP_DISABLE_FAILURE_LOG = '1';

      const tool = new ErrorTestTool(mockCache);
      const infoSpy = vi.spyOn((tool as any).logger, 'info');
      const writeSpy = vi.mocked(fs.writeFileSync);
      writeSpy.mockClear();

      await tool.execute({ errorType: 'timeout' });

      expect(writeSpy).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('failure-log suppressed (reason=disabled-flag)'));
    });

    it('still writes the failure log when no suppression signal is set (regression guard)', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.OMNIFOCUS_MCP_DISABLE_FAILURE_LOG;

      const tool = new ErrorTestTool(mockCache);
      const writeSpy = vi.mocked(fs.writeFileSync);
      writeSpy.mockClear();

      await tool.execute({ errorType: 'timeout' });

      expect(writeSpy).toHaveBeenCalledWith(
        expect.stringContaining('failures-'),
        expect.any(String),
        expect.objectContaining({ flag: 'a' }),
      );
    });
  });

  describe('Schema size regression guard', () => {
    // Prevents a repeat of the 3.2 MB schema explosion (Feb 2026).
    // Root cause: z.lazy() recursive AND/OR/NOT expanded 5 levels deep × 6 discriminatedUnion
    // branches produced ~834K tokens in the MCP tools/list response, breaking Claude Code.
    //
    // Two kinds of guard live here. The 100KB/200KB limits below catch a schema
    // BLOW-UP (expansion bugs); they are not a cost budget. The cost budget is the
    // advertised-surface ceiling at the end of this block.
    //
    // These limits are generous (10× current sizes). If a test fails here, a schema
    // change has likely introduced recursive expansion or branch duplication.
    const MAX_PER_TOOL_CHARS = 100_000; // 100KB per tool (current largest: write ~10KB)
    const MAX_TOTAL_CHARS = 200_000; // 200KB total (current total: ~54KB)

    const allTools = () => [
      new OmniFocusReadTool(mockCache),
      new OmniFocusWriteTool(mockCache),
      new OmniFocusAnalyzeTool(mockCache),
      new SystemTool(mockCache),
    ];

    it('no single tool schema should exceed 100KB', () => {
      for (const tool of allTools()) {
        const schemaJson = JSON.stringify(tool.inputSchema);
        expect(
          schemaJson.length,
          `${tool.name} inputSchema is ${schemaJson.length} chars (limit: ${MAX_PER_TOOL_CHARS}). ` +
            'Likely cause: recursive z.lazy() or discriminatedUnion expansion. ' +
            'Consider a hand-crafted inputSchema override (see OmniFocusReadTool).',
        ).toBeLessThan(MAX_PER_TOOL_CHARS);
      }
    });

    it('total schema size across all tools should not exceed 200KB', () => {
      let totalSize = 0;
      const sizes: Record<string, number> = {};

      for (const tool of allTools()) {
        const size = JSON.stringify(tool.inputSchema).length;
        sizes[tool.name] = size;
        totalSize += size;
      }

      expect(
        totalSize,
        `Total schema size is ${totalSize} chars (limit: ${MAX_TOTAL_CHARS}). ` +
          `Breakdown: ${Object.entries(sizes)
            .map(([name, size]) => `${name}=${size}`)
            .join(', ')}`,
      ).toBeLessThan(MAX_TOTAL_CHARS);
    });

    // OMN-376: the per-turn cost budget. Every turn, an MCP client loads each
    // tool's inputSchema AND its description, so this measures both, across
    // all tools. (It replaces a write-only "inputSchema < 4000" test: a round
    // number with no measured basis that counted ~15% of the real surface,
    // and pushed us to trim clarifying words to satisfy it.)
    //
    // RATCHET, not target: the ceiling is the measured baseline plus ~15%.
    // If this fails, either cut real weight, or raise the ceiling on purpose
    // and say why in the commit message. Update the baseline when you do.
    const ADVERTISED_SURFACE_BASELINE = 25_958; // chars, measured with this change (OMN-376), 2026-10-16
    const ADVERTISED_SURFACE_CEILING = 30_000; // ≈ baseline + 15%

    it('total advertised surface (inputSchema + description, all tools) stays under its ceiling', () => {
      const rows = allTools().map((tool) => {
        const schema = JSON.stringify(tool.inputSchema).length;
        const description = tool.description.length;
        return { name: tool.name, schema, description, total: schema + description };
      });
      const total = rows.reduce((sum, r) => sum + r.total, 0);

      expect(
        total,
        `Advertised surface is ${total} chars (≈${Math.round(total / 4)} tokens per turn; ` +
          `ceiling ${ADVERTISED_SURFACE_CEILING}, baseline ${ADVERTISED_SURFACE_BASELINE}). Per tool: ` +
          rows.map((r) => `${r.name} schema=${r.schema} description=${r.description}`).join('; ') +
          '. Cut real weight, or raise ADVERTISED_SURFACE_CEILING deliberately and say why in the commit.',
      ).toBeLessThan(ADVERTISED_SURFACE_CEILING);
    });
  });
});
