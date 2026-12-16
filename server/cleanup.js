const Database = require('better-sqlite3')
const db = new Database('videoattend.db')

const rows = db.prepare('SELECT id, roll, reg_no, name FROM students ORDER BY id').all()
console.log('Total:', rows.length)
rows.forEach(r => console.log(r.id, r.roll, r.reg_no, r.name))