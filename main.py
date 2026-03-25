"""Pyright LSP Editor Demo"""
import os
from pathlib import Path

# Hover over 'os.path.join' to see type info
result = os.path.join("/hello", "world")

# Hover over 'Path' to see documentation
p = Path("/tmp")

# Type 'p.' to see autocompletion from .venv typestubs
# Ctrl+Click on 'Path' to go to definition
print(result)
print(p.exists())

# Install packages to .venv to see their type info:
#   cd workspace && .venv/bin/pip install requests numpy pandas
