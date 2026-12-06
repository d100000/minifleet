CREATE TABLE IF NOT EXISTS users (
  id INT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  username VARCHAR(64) NOT NULL UNIQUE,
  displayName VARCHAR(100) NOT NULL,
  role ENUM('admin','operator') NOT NULL DEFAULT 'operator',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  mustChangePassword BOOLEAN NOT NULL DEFAULT TRUE,
  passwordHash VARCHAR(192) CHARACTER SET ascii NOT NULL,
  adminSlot TINYINT GENERATED ALWAYS AS (CASE WHEN role='admin' THEN 1 END) STORED,
  createdAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_single_admin (adminSlot),
  CHECK (role <> 'admin' OR enabled=TRUE)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sessions (
  tokenHash BINARY(32) PRIMARY KEY,
  userId INT UNSIGNED NOT NULL,
  expiresAt TIMESTAMP(3) NOT NULL,
  KEY user_sessions (userId), KEY expired_sessions (expiresAt),
  FOREIGN KEY (userId) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS categories (
  id INT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(32) NOT NULL,
  ownerId INT UNSIGNED NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sortOrder INT NOT NULL DEFAULT 0,
  everUsed BOOLEAN NOT NULL DEFAULT FALSE,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  systemKey VARCHAR(32) NULL UNIQUE,
  ownerScope INT UNSIGNED GENERATED ALWAYS AS (IFNULL(ownerId,0)) STORED,
  UNIQUE KEY uq_scoped_name (ownerScope,name),
  FOREIGN KEY (ownerId) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS account_types (
  id INT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(32) NOT NULL,
  ownerId INT UNSIGNED NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sortOrder INT NOT NULL DEFAULT 0,
  everUsed BOOLEAN NOT NULL DEFAULT FALSE,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  systemKey VARCHAR(32) NULL UNIQUE,
  ownerScope INT UNSIGNED GENERATED ALWAYS AS (IFNULL(ownerId,0)) STORED,
  UNIQUE KEY uq_scoped_name (ownerScope,name),
  FOREIGN KEY (ownerId) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS machines (
  id INT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  ownerId INT UNSIGNED NOT NULL,
  creatorId INT UNSIGNED NULL,
  categoryId INT UNSIGNED NOT NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  FOREIGN KEY (ownerId) REFERENCES users(id),
  FOREIGN KEY (creatorId) REFERENCES users(id),
  FOREIGN KEY (categoryId) REFERENCES categories(id),
  uniqueCode CHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  machineId VARCHAR(100) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL DEFAULT '',
  uuId VARCHAR(128) NOT NULL UNIQUE,
  uuSecret TEXT NOT NULL,
  deliveredAt DATE NULL,
  activatedAt DATE NULL,
  macExpiresOn DATE NULL,
  claudeExpiresOn DATE NULL,
  macLoginAccount TEXT NULL,
  macLoginSecret TEXT NULL,
  claudeAccount TEXT NULL,
  claudeSecret TEXT NULL,
  model VARCHAR(160) NOT NULL DEFAULT '',
  chip VARCHAR(128) NOT NULL DEFAULT '',
  memory VARCHAR(80) NOT NULL DEFAULT '',
  storage VARCHAR(80) NOT NULL DEFAULT '',
  serial VARCHAR(128) NOT NULL DEFAULT '',
  os VARCHAR(128) NOT NULL DEFAULT '',
  notes TEXT NOT NULL,
  maintenance BOOLEAN NOT NULL DEFAULT FALSE,
  createdAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_machines_unique_code (uniqueCode)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS leases (
  id INT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  machineId INT UNSIGNED NOT NULL,
  customer VARCHAR(160) NOT NULL,
  contact VARCHAR(160) NOT NULL DEFAULT '',
  startDate DATE NOT NULL,
  endDate DATE NOT NULL,
  amount DECIMAL(12,2) NULL,
  notes TEXT NOT NULL,
  deliveredAt DATE NULL,
  coverageNote VARCHAR(512) NOT NULL DEFAULT '',
  version INT UNSIGNED NOT NULL DEFAULT 1,
  returnedAt DATE NULL,
  createdAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  activeMachineId INT UNSIGNED GENERATED ALWAYS AS
    (CASE WHEN returnedAt IS NULL THEN machineId ELSE NULL END) STORED,
  UNIQUE KEY uq_one_open_lease (activeMachineId),
  KEY lease_history (machineId, id),
  FOREIGN KEY (machineId) REFERENCES machines(id),
  CHECK (startDate <= endDate),
  CHECK (returnedAt IS NULL OR returnedAt >= startDate),
  CHECK (amount IS NULL OR amount >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS activity (
  id INT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  machineId INT UNSIGNED NOT NULL,
  type VARCHAR(40) NOT NULL,
  title VARCHAR(160) NOT NULL,
  detail VARCHAR(512) NOT NULL DEFAULT '',
  createdAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY machine_activity (machineId,id),
  FOREIGN KEY (machineId) REFERENCES machines(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS machine_accounts (
  id INT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  machineId INT UNSIGNED NOT NULL,
  typeId INT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL,
  loginSecret TEXT NULL,
  passwordSecret TEXT NULL,
  infoSecret TEXT NULL,
  expiresOn DATE NULL,
  billingCycle ENUM('monthly','yearly') NULL,
  autoRenew BOOLEAN NOT NULL DEFAULT FALSE,
  billingAnchorOn DATE NULL,
  subscriptionRef VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  productCode VARCHAR(160) NULL,
  renewalAmount DECIMAL(12,2) NULL,
  renewalCurrency CHAR(3) CHARACTER SET ascii NULL,
  autoRenewRevision INT UNSIGNED NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  legacyKey VARCHAR(16) NULL,
  UNIQUE KEY migrated_account (machineId,legacyKey),
  UNIQUE KEY uq_renewal_subscription (subscriptionRef),
  KEY due_accounts (active,expiresOn),
  FOREIGN KEY (machineId) REFERENCES machines(id),
  FOREIGN KEY (typeId) REFERENCES account_types(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS renewal_orders (
  id INT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  idempotencyKey CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  accountId INT UNSIGNED NOT NULL,
  machineId INT UNSIGNED NOT NULL,
  actorId INT UNSIGNED NULL,
  source ENUM('manual','scheduler') NOT NULL,
  providerRevision INT UNSIGNED NOT NULL,
  subscriptionRef VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  productCode VARCHAR(160) NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  currency CHAR(3) CHARACTER SET ascii NOT NULL,
  previousExpiresOn DATE NOT NULL,
  targetExpiresOn DATE NOT NULL,
  billingCycle ENUM('monthly','yearly') NOT NULL,
  status ENUM('pending','processing','succeeded','failed','unknown') NOT NULL DEFAULT 'pending',
  providerOrderRef VARCHAR(191) NULL,
  detailCode VARCHAR(64) NOT NULL DEFAULT '',
  submittedAt TIMESTAMP(3) NULL,
  checkedAt TIMESTAMP(3) NULL,
  createdAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updatedAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_renewal_period(accountId,previousExpiresOn),
  UNIQUE KEY uq_channel_period(providerRevision,subscriptionRef,previousExpiresOn),
  KEY renewal_queue(status,updatedAt),
  KEY renewal_machine(machineId,id),
  FOREIGN KEY (machineId) REFERENCES machines(id),
  FOREIGN KEY (actorId) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS manual_renewal_receipts (
  id INT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  machineId INT UNSIGNED NOT NULL,
  accountId INT UNSIGNED NOT NULL,
  actorId INT UNSIGNED NOT NULL,
  previousExpiresOn DATE NOT NULL,
  expiresOn DATE NOT NULL,
  receiptSecret TEXT NOT NULL,
  createdAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_manual_period(accountId,previousExpiresOn),
  FOREIGN KEY (machineId) REFERENCES machines(id),
  FOREIGN KEY (actorId) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS renewal_provider_versions (
  version INT UNSIGNED PRIMARY KEY,
  name VARCHAR(120) NOT NULL DEFAULT '',
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  createUrl VARCHAR(1024) NOT NULL DEFAULT '',
  queryUrl VARCHAR(1024) NOT NULL DEFAULT '',
  apiKeyEnc TEXT NULL,
  mappingJson JSON NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO renewal_provider_versions (version) VALUES (1);

CREATE TABLE IF NOT EXISTS audit_events (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  requestId VARCHAR(64) NOT NULL,
  actorId INT UNSIGNED NULL,
  ownerId INT UNSIGNED NULL,
  machineId INT UNSIGNED NULL,
  action VARCHAR(100) NOT NULL,
  objectType VARCHAR(48) NULL,
  objectId VARCHAR(128) NULL,
  changes JSON NULL,
  result ENUM('success','failure','denied') NOT NULL DEFAULT 'success',
  source VARCHAR(32) NOT NULL DEFAULT 'panel',
  createdAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY audit_machine (machineId,id), KEY audit_actor (actorId,id),
  KEY audit_date (createdAt,id), KEY audit_request (requestId),
  legacyActivityId INT UNSIGNED NULL UNIQUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS audit_machines (
  eventId BIGINT UNSIGNED NOT NULL,
  machineId INT UNSIGNED NOT NULL,
  PRIMARY KEY (eventId,machineId), KEY machine_history (machineId,eventId),
  FOREIGN KEY (eventId) REFERENCES audit_events(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
