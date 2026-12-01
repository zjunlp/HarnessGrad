#!/usr/bin/env python3
"""CLI compatibility entry for native Claude Code Harness preparation."""
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from tools.harness_setup.configure_claude_harness import main
if __name__=='__main__':raise SystemExit(main())
