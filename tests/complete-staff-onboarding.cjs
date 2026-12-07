'use strict';

const assert = require('node:assert/strict');

async function completeStaffOnboarding(request, token, currentPassword) {
  const newPassword = 'RetailFlow-tests-rotated!';
  const response = await request('POST', '/api/auth/change-password', {
    token,
    body: { currentPassword, newPassword, confirmPassword: newPassword },
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.ok(response.data.token);
  return response.data;
}

module.exports = { completeStaffOnboarding };
