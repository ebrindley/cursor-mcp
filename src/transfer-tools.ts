// Each transfer step runs in a fresh non-login Bash. Probe in that shell.
// Keep GNU -T semantics even if a directory races the final rename.
export const hashTool = `if command -v gsha256sum >/dev/null; then xhash() { gsha256sum; }
elif command -v sha256sum >/dev/null; then xhash() { sha256sum; }
elif command -v shasum >/dev/null; then xhash() { shasum -a 256; }
fi
xprefix() { if [ "$1" = 0 ]; then xhash </dev/null; else head -c "$1" | xhash; fi; }`;

export const moveTool = `if gmv --version 2>/dev/null | grep -q 'GNU coreutils'; then xmove() { gmv "$@"; }
elif mv --version 2>/dev/null | grep -q 'GNU coreutils'; then xmove() { mv "$@"; }
fi`;

export const decodeTool = `if [ "$(printf eA== | base64 -d 2>/dev/null)" = x ]; then xdecode() { base64 -d; }
elif [ "$(printf eA== | base64 -D 2>/dev/null)" = x ]; then xdecode() { base64 -D; }
fi`;

export const uploadTools = [moveTool, decodeTool,
  'command -v xmove >/dev/null && command -v xdecode >/dev/null || { echo "XFER pre tool_missing"; exit 0; }',
].join('\n');
