export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

async function req(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'TeamVault',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/auth/login') onUnauthorized();
    throw new ApiError(res.status, (data && data.error) || res.statusText);
  }
  return data;
}

export const api = {
  login: (username, password) => req('POST', '/api/auth/login', { username, password }),
  logout: () => req('POST', '/api/auth/logout', {}),
  me: () => req('GET', '/api/me'),
  changePassword: (body) => req('PUT', '/api/auth/password', body),

  setupKeys: (body) => req('POST', '/api/keys/setup', body),
  rewrapKey: (body) => req('PUT', '/api/keys/private', body),
  updateEscrow: (escrow, escrow_key_id) => req('PUT', '/api/keys/escrow', { escrow, escrow_key_id }),
  requestRecovery: (body) => req('POST', '/api/recovery', body),

  users: () => req('GET', '/api/users'),
  groups: () => req('GET', '/api/groups'),
  myGroupKeys: () => req('GET', '/api/groups/keys'),
  pendingGrants: () => req('GET', '/api/groups/pending'),
  groupMembers: (id) => req('GET', `/api/groups/${encodeURIComponent(id)}/members`),
  initGroup: (id, public_key, grants) => req('POST', `/api/groups/${encodeURIComponent(id)}/init`, { public_key, grants }),
  addGrants: (id, grants) => req('POST', `/api/groups/${encodeURIComponent(id)}/grants`, { grants }),

  secrets: () => req('GET', '/api/secrets'),
  secret: (id) => req('GET', `/api/secrets/${encodeURIComponent(id)}`),
  createSecret: (data, access) => req('POST', '/api/secrets', { data, access }),
  importSecrets: (source, items) => req('POST', '/api/secrets/import', { source, items }),
  updateSecret: (id, data, version) => req('PUT', `/api/secrets/${encodeURIComponent(id)}`, { data, version }),
  shareSecret: (id, data, version, access) => req('PUT', `/api/secrets/${encodeURIComponent(id)}/share`, { data, version, access }),
  deleteSecret: (id) => req('DELETE', `/api/secrets/${encodeURIComponent(id)}`),
  secretAccess: (id) => req('GET', `/api/secrets/${encodeURIComponent(id)}/access`),

  adminUsers: () => req('GET', '/api/admin/users'),
  createUser: (body) => req('POST', '/api/admin/users', body),
  updateUser: (id, body) => req('PUT', `/api/admin/users/${encodeURIComponent(id)}`, body),
  resetUserPassword: (id, password, must_change_password = true) => req('POST', `/api/admin/users/${encodeURIComponent(id)}/password`, { password, must_change_password }),
  adminGroups: () => req('GET', '/api/admin/groups'),
  createGroup: (name) => req('POST', '/api/admin/groups', { name }),
  deleteGroup: (id) => req('DELETE', `/api/admin/groups/${encodeURIComponent(id)}`),
  adminGroupMembers: (id) => req('GET', `/api/admin/groups/${encodeURIComponent(id)}/members`),
  addGroupMember: (id, userId) => req('PUT', `/api/admin/groups/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`),
  removeGroupMember: (id, userId) => req('DELETE', `/api/admin/groups/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`),
  setRecoveryKey: (public_key, replace) => req('POST', '/api/admin/recovery-key', { public_key, replace }),
  recoveryRequests: () => req('GET', '/api/admin/recovery'),
  approveRecovery: (id, sealed_private_key) => req('POST', `/api/admin/recovery/${encodeURIComponent(id)}/approve`, { sealed_private_key }),
  rejectRecovery: (id) => req('POST', `/api/admin/recovery/${encodeURIComponent(id)}/reject`, {}),
};
