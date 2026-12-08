'use strict';

class BranchRepository {
  constructor(db) {
    this.db = db;
  }

  listActive() {
    return this.db.prepare(`SELECT id, code, name FROM branches WHERE status = 'HoatDong' ORDER BY id`).all();
  }

  findActive(id) {
    return this.db.prepare(`SELECT id, code, name FROM branches WHERE status = 'HoatDong' AND id = ?`).get(id) || null;
  }

  activeSince(id) {
    return this.db.prepare("SELECT created_at FROM branches WHERE status = 'HoatDong' AND id = ?").get(id)?.created_at;
  }

  listRegisters(branchId) {
    return this.db.prepare('SELECT id, branch_id, code, name FROM registers WHERE active = 1 AND branch_id = ? ORDER BY code')
      .all(branchId);
  }

  createBranch(id, name, address, date) {
    this.db.prepare(`INSERT INTO branches (id, code, name, address, status, created_at) VALUES (?, ?, ?, ?, 'HoatDong', ?)`)
      .run(id, id, name, address, date);
    this.createRegister(id, 'POS-01', 'Quầy POS-01');
    return this.findActive(id);
  }

  createRegister(branchId, code, name) {
    const id = branchId + '-' + code;
    return this.db.prepare('INSERT INTO registers (id, branch_id, code, name) VALUES (?, ?, ?, ?) RETURNING *')
      .get(id, branchId, code, name);
  }

  assignUser(userId, branchId, isHq) {
    this.db.prepare(`UPDATE users SET branch_id = ?, is_hq = ?, token_version = token_version + 1,
      updated_at = ? WHERE id = ?`).run(branchId, Number(isHq), new Date().toISOString(), userId);
  }
}

module.exports = { BranchRepository };
