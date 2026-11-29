CREATE TABLE users (
    id                    text PRIMARY KEY,
    username              text NOT NULL UNIQUE,
    display_name          text NOT NULL DEFAULT '',
    email                 text NOT NULL DEFAULT '',
    is_admin              boolean NOT NULL DEFAULT false,
    public_key            text,
    encrypted_private_key text,
    kdf_salt              text,
    kdf_iterations        integer,
    escrow                text,
    escrow_key_id         text,
    created_at            timestamptz NOT NULL DEFAULT now(),
    last_login_at         timestamptz
);

CREATE TABLE sessions (
    token_hash text PRIMARY KEY,
    user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    ip         text NOT NULL DEFAULT '',
    user_agent text NOT NULL DEFAULT ''
);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE groups (
    id         text PRIMARY KEY,
    name       text NOT NULL UNIQUE,
    public_key text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE group_members (
    group_id text NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
    user_id  text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, user_id)
);
CREATE INDEX group_members_user_idx ON group_members (user_id);

-- Group private key, sealed to a member's public key. Removing the membership removes the key.
CREATE TABLE group_keys (
    group_id           text NOT NULL,
    user_id            text NOT NULL,
    sealed_private_key text NOT NULL,
    created_at         timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY (group_id, user_id) REFERENCES group_members (group_id, user_id) ON DELETE CASCADE
);

CREATE TABLE secrets (
    id         text PRIMARY KEY,
    data       text NOT NULL,
    version    integer NOT NULL DEFAULT 1,
    created_by text REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Per-principal access. sealed_key = the secret's data key, sealed to the principal's public key.
CREATE TABLE secret_access (
    secret_id      text NOT NULL REFERENCES secrets (id) ON DELETE CASCADE,
    principal_type text NOT NULL CHECK (principal_type IN ('user', 'group')),
    principal_id   text NOT NULL,
    permission     smallint NOT NULL CHECK (permission BETWEEN 1 AND 3),
    sealed_key     text NOT NULL,
    PRIMARY KEY (secret_id, principal_type, principal_id)
);
CREATE INDEX secret_access_principal_idx ON secret_access (principal_type, principal_id);

CREATE TABLE settings (
    key        text PRIMARY KEY,
    value      text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE recovery_requests (
    id                    text PRIMARY KEY,
    user_id               text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    status                text NOT NULL CHECK (status IN ('pending', 'approved', 'completed', 'rejected', 'cancelled')),
    ephemeral_public_key  text NOT NULL,
    ephemeral_private_enc text NOT NULL,
    kdf_salt              text NOT NULL,
    kdf_iterations        integer NOT NULL,
    sealed_private_key    text NOT NULL DEFAULT '',
    approved_by           text NOT NULL DEFAULT '',
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recovery_requests_user_idx ON recovery_requests (user_id, status);

CREATE TABLE audit_log (
    id         bigserial PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    user_id    text NOT NULL DEFAULT '',
    username   text NOT NULL DEFAULT '',
    action     text NOT NULL,
    secret_id  text NOT NULL DEFAULT '',
    target     text NOT NULL DEFAULT '',
    ip         text NOT NULL DEFAULT '',
    details    text NOT NULL DEFAULT ''
);
CREATE INDEX audit_log_created_idx ON audit_log (created_at DESC);
CREATE INDEX audit_log_secret_idx ON audit_log (secret_id);
CREATE INDEX audit_log_user_idx ON audit_log (user_id);
