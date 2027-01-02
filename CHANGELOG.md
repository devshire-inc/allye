# Changelog

## Unreleased

### MCP server

- When an organization is read-only, every tool now says that nothing was saved, where the person can fix it and that
  the agent must not retry. Before, the refused write looked like a permission failure of the connection.
