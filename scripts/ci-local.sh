#!/bin/bash

# Local CI script - mirrors the GitHub Actions workflow
set -e

echo "🚀 Running Local CI Pipeline..."
echo "================================="

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

print_step() {
    echo -e "\n${BLUE}📋 $1${NC}"
}

# Run a command and handle success/failure
run_command() {
    local cmd="$1"
    local description="$2"
    
    echo -e "${YELLOW}🔧 Running: $description${NC}"
    if eval "$cmd"; then
        print_success "$description completed successfully"
        return 0
    else
        print_error "$description failed"
        return 1
    fi
}

print_success() {
    echo -e "${GREEN}✅ $1${NC}"
}

print_warning() {
    echo -e "${YELLOW}⚠️ $1${NC}"
}

print_error() {
    echo -e "${RED}❌ $1${NC}"
}

# Cross-platform timeout command
# Use gtimeout (from coreutils) on macOS, timeout on Linux
if command -v gtimeout &> /dev/null; then
    TIMEOUT_CMD="gtimeout"
elif command -v timeout &> /dev/null; then
    TIMEOUT_CMD="timeout"
else
    # Fallback: Install coreutils on macOS or skip timeout tests
    if [[ "$OSTYPE" == "darwin"* ]]; then
        print_warning "timeout command not found. Install with: brew install coreutils"
        print_warning "Skipping timeout-based tests..."
        TIMEOUT_CMD=""
    else
        print_error "timeout command not found. Please install coreutils."
        exit 1
    fi
fi

# Step 1: Code formatting check
print_step "Code formatting check"
run_command "npm run format:check" "Code formatting check"

# Step 2: TypeScript compilation
print_step "TypeScript compilation check"
run_command "npm run build" "TypeScript compilation"
print_success "TypeScript compilation successful"

# Step 2: Type checking (src)
print_step "TypeScript type checking"
npm run typecheck
print_success "TypeScript type checking passed"

# Step 2b: Type checking (tests + scripts) — OMN-307
# vitest runs through esbuild, which STRIPS types without checking them, and the
# main tsconfig excludes tests/. So `npm run test:unit` can be fully green while
# tests/ has type errors. CI's Quick Validation runs this separately; without it
# here, "ci:local passed" does not imply CI will pass.
print_step "TypeScript type checking (tests + scripts)"
npm run typecheck:test
print_success "Test/script type checking passed"

# Step 3: Lint check (zero-warnings ceiling — mirrors CI, OMN-212)
print_step "Lint check (eslint --max-warnings=0)"
# `npm run lint` carries --max-warnings=0, so any warning or error fails here via
# exit code — same gate as CI. No error-count tolerance.
if npm run lint; then
    print_success "Lint clean (0 warnings, 0 errors)"
else
    print_error "Lint failed — fix the warning/error or add a justified inline eslint-disable"
    exit 1
fi

# Step 4: Unit tests
print_step "Unit tests"
npm run test:quick
npm run test:unit:month-end
print_success "Unit tests passed"

# Step 5: Integration tests (SKIPPED in pre-push hook for speed)
# Note: Integration tests with real OmniFocus queries run in CI/CD pipeline
# They're too slow for pre-push checks (120+ seconds) but invaluable in CI
# Use: npm run test:integration (or npm test) to run manually when needed
# Pre-push focuses on fast checks: TypeScript, linting, unit tests, MCP startup
print_step "Integration tests"
print_warning "Skipping integration tests in pre-push hook (run 'npm test' manually or in CI)"

# Step 6: MCP Server verification
# Steps 6 and 7 keep one-shot pipes on purpose: `initialize` is answered before
# the startup cache warm begins (OMN-228) and `tools/list` is served by the SDK
# without the tool-call startup gate, so both responses reach stdout before the
# stdin EOF triggers the graceful exit. Only tools/call waits on the warm — that
# is why step 8 goes through verify-deploy.ts (OMN-326). Timeout is a safety net.
print_step "MCP server startup verification"
if [ -n "$TIMEOUT_CMD" ]; then
    # 30s timeout is safety net - server normally responds and exits in ~5s
    echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1.0.0"}}}' | $TIMEOUT_CMD 30s node dist/index.js > /dev/null 2>&1 && print_success "MCP server starts correctly" || (print_error "MCP server startup failed" && exit 1)
else
    print_warning "Skipping MCP server startup test (timeout command not available)"
fi

# Step 7: Tool registration check (one-shot pipe on purpose; see the note above step 6)
print_step "Tool registration verification"
if [ -n "$TIMEOUT_CMD" ]; then
    # 30s timeout is safety net - server normally responds and exits in ~6s (includes cache warming)
    TOOL_COUNT=$(echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | $TIMEOUT_CMD 30s node dist/index.js 2>/dev/null | jq -r '.result.tools | length' 2>/dev/null || echo "0")
    echo "Registered tools: $TOOL_COUNT"

    if [ "$TOOL_COUNT" -eq "4" ]; then
        print_success "All 4 tools registered correctly (3 unified + system diagnostics)"
    else
        print_error "Expected 4 tools (3 unified + system), got $TOOL_COUNT"
        exit 1
    fi
else
    print_warning "Skipping tool registration test (timeout command not available)"
fi

# Step 8: Sample tool execution
# OMN-326: drive the server through scripts/verify-deploy.ts (full init
# handshake, stdin held open, response correlated by JSON-RPC id). The old
# one-shot `echo | node dist/index.js` pipe EOF'd stdin immediately; the server
# then ran the tool to completion behind the startup cache warm (~15s since
# OMN-321 serialized osascript spawns) and exited gracefully without the
# response ever reaching stdout — so this step failed every time. (Steps 6-7
# keep their pipes; see the note above step 6.)
# verify-deploy.ts's header documents its contract: --timeout bounds each RPC
# internally (30s matches test-quick.sh / test-comprehensive.sh and fails a
# dialog-wedged OmniFocus in seconds), exit code is the verdict, and stderr
# carries "VERIFY FAILED: <reason>" plus the server's stderr tail — so both
# streams flow through and this step runs even when steps 6-7 are skipped.
# The explicit `system {operation:"version"}` tool argument matters: with no
# tool, verify-deploy only proves the transport (a success:false envelope still
# exits 0); with one it fails on success:false, as the old grep did. Coverage is
# deliberately the version tool only, as before; data tools are exercised by
# test-quick.sh / test-comprehensive.sh. When coreutils timeout is present it
# wraps the whole invocation as a last-resort bound on the npx/tsx startup
# phase, which verify-deploy's own timers do not cover.
print_step "Sample tool execution test"
if ${TIMEOUT_CMD:+$TIMEOUT_CMD 120s} npx tsx scripts/verify-deploy.ts dist/index.js --timeout 30000 system '{"operation":"version"}'; then
    print_success "Sample tool execution successful"
else
    status=$?
    if [ "$status" -eq 124 ]; then
        # coreutils timeout exit code: the outer 120s bound fired before
        # verify-deploy could report, so there is no VERIFY FAILED line above.
        print_error "Sample tool execution timed out: outer ${TIMEOUT_CMD} 120s bound fired (npx/tsx startup or a stalled event loop)"
    else
        print_error "Sample tool execution failed (exit $status; see VERIFY FAILED above)"
    fi
    exit 1
fi

echo -e "\n${GREEN}🎉 All CI checks passed!${NC}"
echo "================================="
echo -e "${BLUE}Summary:${NC}"
echo "- Code formatting: ✅"
echo "- TypeScript compilation: ✅"
echo "- Type checking (src): ✅"
echo "- Type checking (tests + scripts): ✅"
echo "- Lint: ✅ (eslint --max-warnings=0)"
echo "- Unit tests: ✅"
echo "- Integration tests: ⏭️  (skipped in pre-push, run 'npm test' manually)"
# Steps 6-7 need coreutils timeout and are skipped without it; step 8 does not
# (verify-deploy.ts bounds its own RPCs) and always runs, so its line sits
# outside the gate. Reaching this block at all means step 8 passed (set -e).
if [ -n "$TIMEOUT_CMD" ]; then
    echo "- MCP server startup: ✅"
    echo "- Tool registration: ✅ ($TOOL_COUNT tools)"
else
    echo "- MCP server startup / tool registration: ⚠️ (skipped - install coreutils for timeout command)"
fi
echo "- Sample tool execution: ✅"
echo -e "\n${BLUE}Note: Run 'npm test' to include full integration tests with real OmniFocus queries${NC}"
echo -e "${GREEN}Ready for quick push! 🚀${NC}"