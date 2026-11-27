# Flink SQL for VS Code

Runs Flink SQL against **CMF 2.5 REST SQL** and the **Apache Flink SQL Gateway** (REST API v1–v4) through one internal interface. Documentation: [doc/vscode-extension.md](../../doc/vscode-extension.md) (features, configuration, versions, limitations) and [doc/cmf-rest-sql-api.md](../../doc/cmf-rest-sql-api.md) (CMF endpoints).

```bash
npm install
npm run compile                              # out/
npm run typecheck && npm run lint && npm test
```

F5 in this folder starts an Extension Development Host. *Flink SQL: Add Connection* opens the connection editor; Ctrl/Cmd+Enter runs the statement at the cursor.
