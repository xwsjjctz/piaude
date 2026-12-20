<!-- CODEGRAPH_START -->
## CodeGraph

When exploring or locating code, check whether the repository root contains a .codegraph/ directory. If it does, use CodeGraph before grep, find, or reading source files. Prefer mcp__codegraph__codegraph_explore for related symbols and call paths, or mcp__codegraph__codegraph_node for a symbol or file. If needed, use tool_search to locate CodeGraph tools, or use the shell commands `codegraph explore "<question or symbols>"` and `codegraph node <symbol-or-file>`. Fall back to other tools when CodeGraph is unavailable or the result is insufficient.

If the repository has no .codegraph/ directory, skip CodeGraph. Do not index a repository without the user's request.
<!-- CODEGRAPH_END -->
