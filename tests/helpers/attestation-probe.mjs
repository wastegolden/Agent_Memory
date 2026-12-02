import { DatabaseSync } from 'node:sqlite'

// Tell the test holding the real SQLite lock when MCP is about to step the UPDATE.
const prepare = DatabaseSync.prototype.prepare
DatabaseSync.prototype.prepare = function (sql) {
  const statement = prepare.call(this, sql)
  if (/UPDATE session_roles SET role='owner'/i.test(sql)) process.stderr.write('attesting-owner\n')
  return statement
}
