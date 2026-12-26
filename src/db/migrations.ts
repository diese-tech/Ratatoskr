export type Migration = {
  id: number;
  name: string;
  sql: string;
};

// Centralized, append-only migration list. Each migration runs at most once
// per database (tracked in schema_migrations) and never mutates prior
// entries -- to change a table shape, add a new numbered migration rather
// than editing an already-shipped one.
//
// archive_jobs is intentionally not created yet: its shape depends on the
// still-unimplemented historical export pipeline, so it's reserved for a
// future migration rather than guessed at now.
export const migrations: Migration[] = [
  {
    id: 1,
    name: 'init',
    sql: `
      CREATE TABLE managed_resources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        discord_resource_id TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        resource_type TEXT NOT NULL CHECK (resource_type IN ('role', 'category', 'text_channel', 'voice_channel')),
        logical_key TEXT NOT NULL,
        parent_resource_id TEXT,
        scaffold_domain TEXT NOT NULL CHECK (scaffold_domain IN ('server', 'season', 'division')),
        scaffold_version TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'obsolete')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE (guild_id, discord_resource_id)
      );

      -- At most one *active* managed resource may occupy a given logical key
      -- per guild. Obsolete rows are kept for history/audit, so this is a
      -- partial index rather than a plain UNIQUE column.
      CREATE UNIQUE INDEX idx_managed_resources_active_logical_key
        ON managed_resources (guild_id, logical_key)
        WHERE status = 'active';

      CREATE INDEX idx_managed_resources_guild_domain
        ON managed_resources (guild_id, scaffold_domain, status);

      CREATE TABLE seasons (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        season_number INTEGER NOT NULL,
        display_name TEXT,
        category_name TEXT NOT NULL,
        discord_category_id TEXT,
        status TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('active', 'inactive', 'archived')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        archived_at TEXT,
        UNIQUE (guild_id, season_number)
      );

      -- Enforces "exactly one active season" at the database level, not just
      -- in application code.
      CREATE UNIQUE INDEX idx_seasons_one_active_per_guild
        ON seasons (guild_id)
        WHERE status = 'active';

      CREATE TABLE divisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        division_name TEXT NOT NULL,
        season_id INTEGER REFERENCES seasons (id),
        role_id TEXT,
        captain_access_role_id TEXT,
        category_id TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE (guild_id, division_name)
      );
    `,
  },
  {
    id: 2,
    name: 'authored_logical_keys_and_widened_lifecycle',
    // Two things happen here, per the Ratatoskr Hardening Master Plan (#31):
    //
    // 1. Rename every currently-derivable logical_key from the old
    //    name-derived format (`server:<slugified-name>:...`) to the new
    //    authored-key format (`server:role:<key>`, `server:category:<key>`,
    //    `server:channel:<categoryKey>:<channelKey>:<kind>`,
    //    `season:<N>:channel:<key>:text_channel`). This transforms only
    //    logical_key values already present in managed_resources -- it does
    //    not infer, reconstruct, or fabricate a row for a key that should
    //    exist but doesn't. A missing expected row surfaces afterward as a
    //    normal `create` line in reconciliation output; that's
    //    reconciliation's job, not this migration's. Each UPDATE is a no-op
    //    if the old key has no row (e.g. a fresh database), so this is safe
    //    to run against any environment.
    //
    //    Season channel keys use LIKE + REPLACE on the fixed, known suffix
    //    (e.g. `:schedule:text_channel`) instead of hardcoding season 1, so
    //    a deployment that already provisioned season 2+ before this upgrade
    //    still gets every one of its rows renamed too -- /season create
    //    accepts any positive season number, so scoping this to season 1
    //    only would leave later seasons' rows under the old key format,
    //    causing a UNIQUE (guild_id, discord_resource_id) violation on the
    //    next retry (old key never matches, so it re-adopts the same Discord
    //    channel under the new key). This still only rewrites the five
    //    known, fixed channel-key suffixes -- explicit, finite, and
    //    reviewable -- it does not discover or infer keys generally.
    //
    // 2. Widen two CHECK constraints by rebuilding the table (SQLite cannot
    //    ALTER a CHECK constraint in place): `status` gains 'archived' and
    //    'purged' (#31 Decision 1 -- unused by any code yet, land with
    //    archive/#7 and a future purge command respectively); `resource_type`
    //    gains 'emoji' only (#31 §7 -- also unused yet; 'forum_channel' is
    //    deliberately not added, no current or approved use case).
    sql: `
      UPDATE managed_resources SET logical_key = 'server:role:allfather' WHERE logical_key = 'server:allfather:role';
      UPDATE managed_resources SET logical_key = 'server:role:aesir' WHERE logical_key = 'server:aesir:role';
      UPDATE managed_resources SET logical_key = 'server:role:valkyries' WHERE logical_key = 'server:valkyries:role';
      UPDATE managed_resources SET logical_key = 'server:role:production' WHERE logical_key = 'server:production:role';
      UPDATE managed_resources SET logical_key = 'server:role:org_owner' WHERE logical_key = 'server:org-owner:role';
      UPDATE managed_resources SET logical_key = 'server:role:captain' WHERE logical_key = 'server:captain:role';
      UPDATE managed_resources SET logical_key = 'server:role:player' WHERE logical_key = 'server:player:role';
      UPDATE managed_resources SET logical_key = 'server:role:free_agent' WHERE logical_key = 'server:free-agent:role';

      UPDATE managed_resources SET logical_key = 'server:category:welcome' WHERE logical_key = 'server:welcome:category';
      UPDATE managed_resources SET logical_key = 'server:category:league_information' WHERE logical_key = 'server:league-information:category';
      UPDATE managed_resources SET logical_key = 'server:category:community' WHERE logical_key = 'server:community:category';
      UPDATE managed_resources SET logical_key = 'server:category:org_owners' WHERE logical_key = 'server:org-owners:category';
      UPDATE managed_resources SET logical_key = 'server:category:production' WHERE logical_key = 'server:production:category';
      UPDATE managed_resources SET logical_key = 'server:category:admin' WHERE logical_key = 'server:admin:category';

      UPDATE managed_resources SET logical_key = 'server:channel:welcome:welcome:text_channel' WHERE logical_key = 'server:welcome:welcome:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:welcome:rules:text_channel' WHERE logical_key = 'server:welcome:rules:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:welcome:announcements:text_channel' WHERE logical_key = 'server:welcome:announcements:text_channel';

      UPDATE managed_resources SET logical_key = 'server:channel:league_information:about_ysl:text_channel' WHERE logical_key = 'server:league-information:about-ysl:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:league_information:league_rules:text_channel' WHERE logical_key = 'server:league-information:league-rules:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:league_information:faq:text_channel' WHERE logical_key = 'server:league-information:faq:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:league_information:sign_ups:text_channel' WHERE logical_key = 'server:league-information:sign-ups:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:league_information:patch_notes:text_channel' WHERE logical_key = 'server:league-information:patch-notes:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:league_information:role_select:text_channel' WHERE logical_key = 'server:league-information:role-select:text_channel';

      UPDATE managed_resources SET logical_key = 'server:channel:community:general:text_channel' WHERE logical_key = 'server:community:general:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:community:smite_chat:text_channel' WHERE logical_key = 'server:community:smite-chat:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:community:lfg:text_channel' WHERE logical_key = 'server:community:lfg:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:community:self_promo:text_channel' WHERE logical_key = 'server:community:self-promo:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:community:clips_and_highlights:text_channel' WHERE logical_key = 'server:community:clips-and-highlights:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:community:general_voice:voice_channel' WHERE logical_key = 'server:community:general:voice_channel';

      UPDATE managed_resources SET logical_key = 'server:channel:org_owners:org_owner_lounge:text_channel' WHERE logical_key = 'server:org-owners:org-owner-lounge:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:org_owners:org_admin_discussion:text_channel' WHERE logical_key = 'server:org-owners:org-admin-discussion:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:org_owners:org_owner_meeting:voice_channel' WHERE logical_key = 'server:org-owners:org-owner-meeting:voice_channel';

      UPDATE managed_resources SET logical_key = 'server:channel:production:production_chat:text_channel' WHERE logical_key = 'server:production:production-chat:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:production:broadcast_planning:text_channel' WHERE logical_key = 'server:production:broadcast-planning:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:production:org_graphics:text_channel' WHERE logical_key = 'server:production:org-graphics:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:production:production_room:voice_channel' WHERE logical_key = 'server:production:production-room:voice_channel';

      UPDATE managed_resources SET logical_key = 'server:channel:admin:meeting_of_the_minds:text_channel' WHERE logical_key = 'server:admin:meeting-of-the-minds:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:admin:staff_ops:text_channel' WHERE logical_key = 'server:admin:staff-ops:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:admin:audit_log:text_channel' WHERE logical_key = 'server:admin:audit-log:text_channel';
      UPDATE managed_resources SET logical_key = 'server:channel:admin:staff_room:voice_channel' WHERE logical_key = 'server:admin:staff-room:voice_channel';

      UPDATE managed_resources SET logical_key = REPLACE(logical_key, ':banned-content:text_channel', ':channel:banned_content:text_channel') WHERE logical_key LIKE 'season:%:banned-content:text_channel';
      UPDATE managed_resources SET logical_key = REPLACE(logical_key, ':schedule:text_channel', ':channel:schedule:text_channel') WHERE logical_key LIKE 'season:%:schedule:text_channel';
      UPDATE managed_resources SET logical_key = REPLACE(logical_key, ':standings:text_channel', ':channel:standings:text_channel') WHERE logical_key LIKE 'season:%:standings:text_channel';
      UPDATE managed_resources SET logical_key = REPLACE(logical_key, ':rosters:text_channel', ':channel:rosters:text_channel') WHERE logical_key LIKE 'season:%:rosters:text_channel';
      UPDATE managed_resources SET logical_key = REPLACE(logical_key, ':transactions:text_channel', ':channel:transactions:text_channel') WHERE logical_key LIKE 'season:%:transactions:text_channel';

      CREATE TABLE managed_resources_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        discord_resource_id TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        resource_type TEXT NOT NULL CHECK (resource_type IN ('role', 'category', 'text_channel', 'voice_channel', 'emoji')),
        logical_key TEXT NOT NULL,
        parent_resource_id TEXT,
        scaffold_domain TEXT NOT NULL CHECK (scaffold_domain IN ('server', 'season', 'division')),
        scaffold_version TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'obsolete', 'archived', 'purged')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE (guild_id, discord_resource_id)
      );

      INSERT INTO managed_resources_new SELECT * FROM managed_resources;

      DROP TABLE managed_resources;
      ALTER TABLE managed_resources_new RENAME TO managed_resources;

      CREATE UNIQUE INDEX idx_managed_resources_active_logical_key
        ON managed_resources (guild_id, logical_key)
        WHERE status = 'active';

      CREATE INDEX idx_managed_resources_guild_domain
        ON managed_resources (guild_id, scaffold_domain, status);
    `,
  },
  {
    id: 3,
    name: 'division_authored_key_identity',
    // #31 Defect 1: the divisions table has zero rows in production (nothing
    // ever wired a db through to provisionDivision until this migration's
    // accompanying PR), so this is a schema change, not a data migration --
    // there is nothing to preserve or reconstruct. division_name is renamed
    // to division_key because it now holds the division's authored, stable
    // key (e.g. 'vanaheim'), not its display name -- identity vs.
    // presentation, same split already applied to managed_resources.
    // display_name is a new column holding the current presentational name
    // (e.g. 'Vanaheim'), free to change on every provisioning run without
    // affecting this row's identity. SQLite's RENAME COLUMN (available since
    // 3.25, well below the 3.53 this project's better-sqlite3 bundles)
    // updates the table's own UNIQUE (guild_id, division_name) constraint
    // definition automatically -- no full table rebuild needed here, unlike
    // migration 2's CHECK-constraint widening.
    sql: `
      ALTER TABLE divisions RENAME COLUMN division_name TO division_key;
      ALTER TABLE divisions ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    id: 4,
    name: 'scout_config',
    sql: `
      CREATE TABLE scout_config (
        guild_id TEXT PRIMARY KEY,
        authorized_role_ids TEXT NOT NULL DEFAULT '[]',
        solo_emoji_id TEXT,
        jungle_emoji_id TEXT,
        mid_emoji_id TEXT,
        support_emoji_id TEXT,
        carry_emoji_id TEXT,
        timezone TEXT NOT NULL DEFAULT 'America/New_York',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
    `,
  },
  {
    id: 5,
    name: 'scout_setups_and_signups',
    sql: `
      CREATE TABLE scout_setups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        division_id INTEGER NOT NULL REFERENCES divisions(id),
        division_key TEXT NOT NULL,
        division_display_name TEXT NOT NULL,
        created_by TEXT NOT NULL,
        signup_channel_id TEXT NOT NULL,
        results_channel_id TEXT NOT NULL,
        division_role_id TEXT NOT NULL,
        solo_emoji_id TEXT NOT NULL,
        jungle_emoji_id TEXT NOT NULL,
        mid_emoji_id TEXT NOT NULL,
        support_emoji_id TEXT NOT NULL,
        carry_emoji_id TEXT NOT NULL,
        signup_message_id TEXT UNIQUE,
        start_at INTEGER NOT NULL,
        role_limit INTEGER NOT NULL CHECK (role_limit BETWEEN 1 AND 5),
        note TEXT,
        status TEXT NOT NULL DEFAULT 'posting'
          CHECK (status IN ('posting', 'open', 'roster_ready', 'published', 'cancelled', 'posting_failed')),
        version INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE INDEX idx_scout_setups_guild_division_status
        ON scout_setups(guild_id, division_id, status);
      CREATE INDEX idx_scout_setups_signup_message
        ON scout_setups(signup_message_id);

      CREATE TABLE scout_signups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        setup_id INTEGER NOT NULL REFERENCES scout_setups(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('solo', 'jungle', 'mid', 'support', 'carry')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE (setup_id, user_id, role)
      );

      CREATE INDEX idx_scout_signups_setup ON scout_signups(setup_id);
    `,
  },
  {
    id: 6,
    name: 'scout_roster_slots',
    sql: `
      CREATE TABLE scout_roster_slots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        setup_id INTEGER NOT NULL REFERENCES scout_setups(id) ON DELETE CASCADE,
        team TEXT NOT NULL CHECK (team IN ('team_one', 'team_two')),
        role TEXT NOT NULL CHECK (role IN ('solo', 'jungle', 'mid', 'support', 'carry')),
        user_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE (setup_id, team, role)
      );
      CREATE INDEX idx_scout_roster_slots_setup ON scout_roster_slots(setup_id);
    `,
  },
  {
    id: 7,
    name: 'scout_roster_staff_override',
    sql: `
      ALTER TABLE scout_roster_slots ADD COLUMN staff_assigned INTEGER NOT NULL DEFAULT 0
        CHECK (staff_assigned IN (0, 1));
    `,
  },
  {
    id: 8,
    name: 'scout_result_message',
    sql: `
      ALTER TABLE scout_setups ADD COLUMN result_message_id TEXT;
      CREATE UNIQUE INDEX idx_scout_setups_result_message ON scout_setups(result_message_id);
    `,
  },
  {
    id: 9,
    name: 'optional_scout_fill_signup',
    sql: `
      ALTER TABLE scout_config ADD COLUMN fill_emoji_id TEXT;
      ALTER TABLE scout_setups ADD COLUMN fill_emoji_id TEXT;

      CREATE TABLE scout_signups_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        setup_id INTEGER NOT NULL REFERENCES scout_setups(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('solo', 'jungle', 'mid', 'support', 'carry', 'fill')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE (setup_id, user_id, role)
      );

      INSERT INTO scout_signups_new (id, setup_id, user_id, role, created_at)
        SELECT id, setup_id, user_id, role, created_at FROM scout_signups;
      DROP TABLE scout_signups;
      ALTER TABLE scout_signups_new RENAME TO scout_signups;
      CREATE INDEX idx_scout_signups_setup ON scout_signups(setup_id);
    `,
  },
  {
    id: 10,
    name: 'scout_setup_eligibility_role',
    sql: `
      ALTER TABLE scout_setups ADD COLUMN eligibility_role_id TEXT;
    `,
  },
  {
    id: 11,
    name: 'two_game_scout_rosters',
    sql: `
      ALTER TABLE scout_setups ADD COLUMN game_count INTEGER NOT NULL DEFAULT 1
        CHECK (game_count IN (1, 2));

      CREATE TABLE scout_roster_slots_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        setup_id INTEGER NOT NULL REFERENCES scout_setups(id) ON DELETE CASCADE,
        game_number INTEGER NOT NULL DEFAULT 1 CHECK (game_number IN (1, 2)),
        team TEXT NOT NULL CHECK (team IN ('team_one', 'team_two')),
        role TEXT NOT NULL CHECK (role IN ('solo', 'jungle', 'mid', 'support', 'carry')),
        user_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        staff_assigned INTEGER NOT NULL DEFAULT 0 CHECK (staff_assigned IN (0, 1)),
        UNIQUE (setup_id, game_number, team, role)
      );
      INSERT INTO scout_roster_slots_new (
        id, setup_id, game_number, team, role, user_id, created_at, updated_at, staff_assigned
      ) SELECT id, setup_id, 1, team, role, user_id, created_at, updated_at, staff_assigned
        FROM scout_roster_slots;
      DROP TABLE scout_roster_slots;
      ALTER TABLE scout_roster_slots_new RENAME TO scout_roster_slots;
      CREATE INDEX idx_scout_roster_slots_setup ON scout_roster_slots(setup_id);
    `,
  },
  {
    id: 12,
    name: 'division_manager_and_captain_roles',
    sql: `
      ALTER TABLE divisions RENAME COLUMN captain_access_role_id TO captain_role_id;
      ALTER TABLE divisions ADD COLUMN manager_role_id TEXT;

      UPDATE managed_resources
      SET logical_key = REPLACE(logical_key, ':captain_access_role', ':captain_role'),
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE scaffold_domain = 'division'
        AND logical_key LIKE 'division:%:captain_access_role';
    `,
  },
  {
    id: 13,
    name: 'scout_operations_binding',
    sql: `
      ALTER TABLE scout_config ADD COLUMN operations_category_id TEXT;
      ALTER TABLE scout_config ADD COLUMN operations_channel_id TEXT;
    `,
  },
  {
    id: 14,
    name: 'scout_control_panels',
    sql: `
      ALTER TABLE scout_setups ADD COLUMN operations_channel_id TEXT;
      ALTER TABLE scout_setups ADD COLUMN control_message_id TEXT;
      ALTER TABLE scout_setups ADD COLUMN signup_post_reconciled INTEGER NOT NULL DEFAULT 0
        CHECK (signup_post_reconciled IN (0, 1));
      CREATE UNIQUE INDEX idx_scout_setups_control_message ON scout_setups(control_message_id);
    `,
  },
  {
    id: 15,
    name: 'durable_published_roster_updates',
    sql: `
      CREATE TABLE scout_roster_updates (
        setup_id INTEGER PRIMARY KEY REFERENCES scout_setups(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        notice TEXT NOT NULL,
        message_reconciled INTEGER NOT NULL DEFAULT 0 CHECK (message_reconciled IN (0, 1)),
        notice_attempted INTEGER NOT NULL DEFAULT 0 CHECK (notice_attempted IN (0, 1))
      );
    `,
  },
  {
    id: 16,
    name: 'scout_readiness_cards',
    sql: `
      CREATE TABLE scout_readiness_cards (
        setup_id INTEGER PRIMARY KEY REFERENCES scout_setups(id) ON DELETE CASCADE,
        telemetry_message_id TEXT UNIQUE,
        telemetry_attempted INTEGER NOT NULL DEFAULT 0 CHECK (telemetry_attempted IN (0, 1)),
        control_attempted INTEGER NOT NULL DEFAULT 0 CHECK (control_attempted IN (0, 1)),
        creator_notification_attempted INTEGER NOT NULL DEFAULT 0 CHECK (creator_notification_attempted IN (0, 1)),
        snapshot_json TEXT
      );
    `,
  },
  {
    id: 17,
    name: 'scout_completion_records',
    sql: `
      CREATE TABLE scout_completions (
        setup_id INTEGER PRIMARY KEY REFERENCES scout_setups(id) ON DELETE CASCADE,
        finished_by TEXT NOT NULL,
        finished_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        posts_reconciled INTEGER NOT NULL DEFAULT 0 CHECK (posts_reconciled IN (0, 1))
      );
    `,
  },
  {
    id: 18,
    name: 'scout_working_roster_foundation',
    sql: `
      CREATE TABLE scout_coordination (
        setup_id INTEGER PRIMARY KEY REFERENCES scout_setups(id) ON DELETE CASCADE,
        organizer_user_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      INSERT INTO scout_coordination (setup_id, organizer_user_id)
        SELECT id, created_by FROM scout_setups;

      CREATE TABLE scout_game_hosts (
        setup_id INTEGER NOT NULL REFERENCES scout_setups(id) ON DELETE CASCADE,
        game_number INTEGER NOT NULL CHECK (game_number IN (1, 2)),
        lobby_host_user_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY (setup_id, game_number)
      );

      ALTER TABLE scout_roster_slots ADD COLUMN off_role INTEGER NOT NULL DEFAULT 0
        CHECK (off_role IN (0, 1));
      ALTER TABLE scout_roster_slots ADD COLUMN assigned_by_user_id TEXT;
      ALTER TABLE scout_roster_slots ADD COLUMN replacement_needed INTEGER NOT NULL DEFAULT 0
        CHECK (replacement_needed IN (0, 1));
      ALTER TABLE scout_roster_slots ADD COLUMN replacement_requested_at TEXT;

      CREATE UNIQUE INDEX idx_scout_roster_slots_setup_user
        ON scout_roster_slots(setup_id, user_id);

      CREATE TABLE scout_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        setup_id INTEGER NOT NULL REFERENCES scout_setups(id) ON DELETE CASCADE,
        setup_version INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        actor_user_id TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX idx_scout_events_setup_id ON scout_events(setup_id, id);

      CREATE TABLE scout_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        setup_id INTEGER NOT NULL REFERENCES scout_setups(id) ON DELETE CASCADE,
        game_number INTEGER CHECK (game_number IN (1, 2)),
        kind TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        nonce TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        payload_json TEXT,
        state TEXT NOT NULL DEFAULT 'scheduled'
          CHECK (state IN ('scheduled', 'attempted', 'sent', 'skipped')),
        attempted_at INTEGER,
        sent_at INTEGER,
        message_id TEXT,
        skipped_reason TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX idx_scout_notifications_state_due
        ON scout_notifications(state, due_at);
      CREATE INDEX idx_scout_notifications_cooldown
        ON scout_notifications(setup_id, kind, game_number, attempted_at);
    `,
  },
  {
    id: 19,
    name: 'scout_automatic_lifecycle_cleanup',
    sql: `
      CREATE TABLE scout_lifecycle_cleanups (
        setup_id INTEGER PRIMARY KEY REFERENCES scout_setups(id) ON DELETE CASCADE,
        action TEXT NOT NULL CHECK (action IN ('cancelled', 'finished')),
        status_before TEXT NOT NULL CHECK (status_before IN ('open', 'roster_ready', 'published')),
        reason TEXT NOT NULL CHECK (reason = 'automatic_deadline'),
        scheduled_start_at INTEGER NOT NULL,
        deadline_at INTEGER NOT NULL,
        processed_at INTEGER NOT NULL,
        actor_user_id TEXT NOT NULL,
        discord_state TEXT NOT NULL DEFAULT 'pending' CHECK (discord_state IN ('pending', 'reconciled')),
        discord_reconciled_at INTEGER,
        alert_attempted_at INTEGER,
        alert_reference TEXT,
        last_error_at INTEGER
      );

      CREATE INDEX idx_scout_lifecycle_cleanups_discord_state
        ON scout_lifecycle_cleanups(discord_state, deadline_at, setup_id);

      CREATE TABLE scout_lifecycle_recovery_attempts (
        setup_id INTEGER PRIMARY KEY REFERENCES scout_setups(id) ON DELETE CASCADE,
        last_attempted_at INTEGER NOT NULL
      );
    `,
  },
  {
    id: 20,
    name: 'scout_lifecycle_staff_alert_delivery',
    sql: `
      ALTER TABLE scout_lifecycle_cleanups ADD COLUMN alert_delivered_at INTEGER;
      ALTER TABLE scout_lifecycle_recovery_attempts ADD COLUMN alert_reference TEXT;
      ALTER TABLE scout_lifecycle_recovery_attempts ADD COLUMN alert_attempted_at INTEGER;
      ALTER TABLE scout_lifecycle_recovery_attempts ADD COLUMN alert_delivered_at INTEGER;
    `,
  },
  {
    id: 21,
    name: 'league_operations_transactions_and_daily_audits',
    sql: `
      CREATE TABLE league_daily_audits (
        guild_id TEXT NOT NULL,
        audit_date TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('passed', 'failed')),
        issues_json TEXT NOT NULL DEFAULT '[]',
        completed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY (guild_id, audit_date)
      );

      CREATE TABLE league_transactions (
        reference TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('trade', 'drop', 'pickup', 'rename')),
        actor_user_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'applying_discord', 'applying_sheets', 'announcement_pending', 'completed', 'failed', 'reconciliation_required'
        )),
        announcement_id TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE INDEX idx_league_transactions_guild_status
        ON league_transactions (guild_id, status, created_at);
    `,
  },
  {
    id: 22,
    name: 'league_reconciliation_alert_delivery',
    sql: `
      ALTER TABLE league_transactions ADD COLUMN reconciliation_alerted_at TEXT;
    `,
  },
  {
    id: 23,
    name: 'league_sheet_reconciliation_tickets',
    sql: `
      CREATE TABLE league_reconciliation_tickets (
        reference TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'resolved')) DEFAULT 'open',
        alerted_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE INDEX idx_league_reconciliation_tickets_delivery
        ON league_reconciliation_tickets (status, alerted_at, created_at);
      CREATE INDEX idx_league_reconciliation_tickets_guild_fingerprint
        ON league_reconciliation_tickets (guild_id, fingerprint, status);
    `,
  },
  {
    id: 24,
    name: 'league_transaction_previews',
    sql: `
      CREATE TABLE league_transaction_previews (
        guild_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        intent_key TEXT NOT NULL,
        plan_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY (guild_id, actor_user_id, intent_key)
      );
    `,
  },
  {
    id: 25,
    name: 'league_departure_transactions',
    sql: `
      CREATE TABLE league_transactions_v25 (
        reference TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('trade', 'drop', 'pickup', 'rename', 'departure')),
        actor_user_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'applying_discord', 'applying_sheets', 'announcement_pending', 'completed', 'failed', 'reconciliation_required'
        )),
        announcement_id TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        reconciliation_alerted_at TEXT
      );

      INSERT INTO league_transactions_v25 (
        reference, guild_id, kind, actor_user_id, payload_json, status,
        announcement_id, error_message, created_at, updated_at, reconciliation_alerted_at
      )
      SELECT
        reference, guild_id, kind, actor_user_id, payload_json, status,
        announcement_id, error_message, created_at, updated_at, reconciliation_alerted_at
      FROM league_transactions;

      DROP TABLE league_transactions;
      ALTER TABLE league_transactions_v25 RENAME TO league_transactions;
      CREATE INDEX idx_league_transactions_guild_status
        ON league_transactions (guild_id, status, created_at);
    `,
  },
  {
    id: 26,
    name: 'league_self_drop_transactions',
    sql: `
      CREATE TABLE league_transactions_v26 (
        reference TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('trade', 'drop', 'pickup', 'rename', 'departure', 'self-drop')),
        actor_user_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'applying_discord', 'applying_sheets', 'announcement_pending', 'completed', 'failed', 'reconciliation_required'
        )),
        announcement_id TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        reconciliation_alerted_at TEXT
      );

      INSERT INTO league_transactions_v26 (
        reference, guild_id, kind, actor_user_id, payload_json, status,
        announcement_id, error_message, created_at, updated_at, reconciliation_alerted_at
      )
      SELECT
        reference, guild_id, kind, actor_user_id, payload_json, status,
        announcement_id, error_message, created_at, updated_at, reconciliation_alerted_at
      FROM league_transactions;

      DROP TABLE league_transactions;
      ALTER TABLE league_transactions_v26 RENAME TO league_transactions;
      CREATE INDEX idx_league_transactions_guild_status
        ON league_transactions (guild_id, status, created_at);
    `,
  },
  {
    id: 27,
    name: 'scheduled_league_audit_cards',
    sql: `
      CREATE TABLE league_audit_cards (
        guild_id TEXT PRIMARY KEY,
        result TEXT NOT NULL CHECK (result IN ('clean', 'dirty', 'error')),
        findings_json TEXT NOT NULL,
        run_reference TEXT NOT NULL,
        run_at TEXT NOT NULL,
        trigger TEXT NOT NULL CHECK (trigger IN ('startup', 'scheduled')),
        phase TEXT NOT NULL CHECK (phase IN ('send_pending', 'delete_pending', 'settled')),
        send_attempted INTEGER NOT NULL DEFAULT 0 CHECK (send_attempted IN (0, 1)),
        current_message_id TEXT,
        stale_message_id TEXT,
        next_run_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
    `,
  },
  {
    id: 28,
    name: 'league_audit_repairs',
    sql: `
      CREATE TABLE league_audit_repairs (
        reference TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        audit_reference TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        finding TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN (
          'use-league-name', 'use-roster-name', 'repair-roles', 'sync-public-roster', 'mark-inactive'
        )),
        status TEXT NOT NULL CHECK (status IN ('applying', 'completed', 'failed', 'reconciliation_required')),
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE INDEX idx_league_audit_repairs_guild_status
        ON league_audit_repairs (guild_id, status, created_at);
    `,
  },
  {
    id: 29,
    name: 'discord_authoritative_league_audit_names',
    sql: `
      CREATE TABLE league_audit_repairs_v29 (
        reference TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        audit_reference TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        finding TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN (
          'use-discord-name', 'use-league-name', 'use-roster-name', 'repair-roles', 'sync-public-roster', 'mark-inactive'
        )),
        status TEXT NOT NULL CHECK (status IN ('applying', 'completed', 'failed', 'reconciliation_required')),
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      INSERT INTO league_audit_repairs_v29 (
        reference, guild_id, audit_reference, actor_user_id, finding, action,
        status, error_message, created_at, updated_at
      )
      SELECT
        reference, guild_id, audit_reference, actor_user_id, finding, action,
        status, error_message, created_at, updated_at
      FROM league_audit_repairs;

      DROP TABLE league_audit_repairs;
      ALTER TABLE league_audit_repairs_v29 RENAME TO league_audit_repairs;
      CREATE INDEX idx_league_audit_repairs_guild_status
        ON league_audit_repairs (guild_id, status, created_at);
    `,
  },
  {
    id: 30,
    name: 'durable_league_ops',
    sql: `
      CREATE TABLE league_jobs (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        reference TEXT NOT NULL UNIQUE,
        guild_id TEXT NOT NULL,
        type TEXT NOT NULL,
        priority INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('QUEUED','LOADING','VALIDATING','APPLYING','VERIFYING','COMPLETED','BLOCKED_REVIEW','RETRYING','RECONCILIATION_REQUIRED','FAILED')),
        dedupe_key TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        available_at TEXT NOT NULL,
        last_error TEXT,
        result_json TEXT,
        dismissed_at TEXT,
        UNIQUE(guild_id, dedupe_key)
      );
      CREATE TABLE league_job_approvals (
        guild_id TEXT NOT NULL, dedupe_key TEXT NOT NULL, reference TEXT NOT NULL REFERENCES league_jobs(reference),
        PRIMARY KEY(guild_id,dedupe_key)
      );
      CREATE INDEX league_jobs_ready ON league_jobs(guild_id, status, priority, sequence);
      CREATE TABLE league_verified_members (
        guild_id TEXT NOT NULL,
        discord_id TEXT NOT NULL,
        state_json TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        verified_at TEXT NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY(guild_id, discord_id)
      );
      CREATE TABLE league_findings (
        guild_id TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        findings_json TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        PRIMARY KEY(guild_id, resource_key)
      );
      ALTER TABLE league_transaction_previews ADD COLUMN approval_reference TEXT;
      ALTER TABLE league_audit_cards ADD COLUMN pending_card_json TEXT;
      ALTER TABLE league_audit_cards ADD COLUMN last_targeted_at TEXT;
      ALTER TABLE league_audit_cards ADD COLUMN last_full_at TEXT;
      ALTER TABLE league_audit_cards ADD COLUMN last_repost_at TEXT;
    `,
  },
  {
    id: 31,
    name: 'league_resolved_alert_cleanup',
    sql: `
      CREATE TABLE league_alert_cleanup (
        guild_id TEXT NOT NULL,
        reference TEXT NOT NULL,
        cleaned_at TEXT NOT NULL,
        PRIMARY KEY (guild_id, reference)
      );
    `,
  },
  {
    id: 32,
    name: 'league_repair_manual_resolution',
    sql: `CREATE TABLE league_repair_resolutions (
      reference TEXT PRIMARY KEY REFERENCES league_audit_repairs(reference),
      guild_id TEXT NOT NULL,
      actor_user_id TEXT NOT NULL,
      verification_fingerprint TEXT NOT NULL,
      verification_json TEXT NOT NULL,
      resolved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );`,
  },
  {
    id: 33,
    name: 'league_clean_full_audit_evidence',
    sql: 'ALTER TABLE league_audit_cards ADD COLUMN last_clean_full_at TEXT;',
  },
  {
    id: 34,
    name: 'league_account_replacements',
    sql: `
      CREATE TABLE league_account_replacements (
        reference TEXT PRIMARY KEY REFERENCES league_jobs(reference),
        guild_id TEXT NOT NULL,
        old_discord_id TEXT NOT NULL,
        new_discord_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        before_fingerprint TEXT NOT NULL,
        after_fingerprint TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('prepared','applying_admin','applying_public','applying_discord','verifying','completed','failed','reconciliation_required')),
        verification_json TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        CHECK(old_discord_id <> new_discord_id)
      );
      CREATE UNIQUE INDEX league_replacement_old ON league_account_replacements(guild_id,old_discord_id) WHERE status <> 'failed';
      CREATE UNIQUE INDEX league_replacement_new ON league_account_replacements(guild_id,new_discord_id) WHERE status <> 'failed';
      CREATE TABLE league_account_replacement_evidence (
        reference TEXT NOT NULL REFERENCES league_account_replacements(reference),
        job_reference TEXT NOT NULL REFERENCES league_jobs(reference),
        PRIMARY KEY(reference,job_reference)
      );
    `,
  },
  {
    id: 35,
    name: 'permanent_open_inhouses',
    sql: `
      -- SQLite 3.53+ supports changing nullability without rebuilding the parent
      -- table or touching its signup/roster/history children.
      ALTER TABLE scout_setups ALTER division_id DROP NOT NULL;
      ALTER TABLE scout_setups ADD COLUMN workflow TEXT NOT NULL DEFAULT 'scout'
        CHECK ((workflow = 'scout' AND division_id IS NOT NULL)
          OR (workflow = 'inhouse' AND division_id IS NULL AND eligibility_role_id IS NULL));
      CREATE TABLE inhouse_config (
        guild_id TEXT PRIMARY KEY,
        category_id TEXT NOT NULL,
        role_name TEXT NOT NULL,
        channel_name TEXT NOT NULL,
        role_id TEXT,
        channel_id TEXT,
        optin_message_id TEXT,
        optin_emoji TEXT NOT NULL,
        provisioning_ref TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE TABLE inhouse_subscriptions (
        guild_id TEXT NOT NULL REFERENCES inhouse_config(guild_id),
        user_id TEXT NOT NULL,
        subscribed INTEGER NOT NULL CHECK(subscribed IN (0,1)),
        revision INTEGER NOT NULL DEFAULT 1,
        pending INTEGER NOT NULL DEFAULT 1 CHECK(pending IN (0,1)),
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(guild_id,user_id)
      );
    `,
  },
  {
    id: 36,
    name: 'guild_role_inventory',
    sql: `
      CREATE TABLE guild_inventory_members (
        guild_id TEXT NOT NULL, discord_id TEXT NOT NULL, display_name TEXT NOT NULL,
        bot INTEGER NOT NULL CHECK(bot IN (0,1)), present INTEGER NOT NULL CHECK(present IN (0,1)),
        role_ids_json TEXT NOT NULL CHECK(json_valid(role_ids_json)), observed_at TEXT NOT NULL,
        PRIMARY KEY(guild_id,discord_id)
      );
      CREATE TABLE guild_inventory_roles (
        guild_id TEXT NOT NULL, role_id TEXT NOT NULL, name TEXT NOT NULL,
        present INTEGER NOT NULL CHECK(present IN (0,1)), observed_at TEXT NOT NULL,
        PRIMARY KEY(guild_id,role_id)
      );
      CREATE TABLE guild_inventory_sync (
        guild_id TEXT PRIMARY KEY, last_full_at TEXT NOT NULL, member_count INTEGER NOT NULL
      );
    `,
  },
  {
    id: 37,
    name: 'staff_reinstatement_reviews',
    sql: `
      CREATE TABLE league_transactions_v37 (
        reference TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('trade', 'drop', 'pickup', 'rename', 'departure', 'self-drop', 'reinstatement')),
        actor_user_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'applying_discord', 'applying_sheets', 'announcement_pending', 'completed', 'failed', 'reconciliation_required'
        )),
        announcement_id TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        reconciliation_alerted_at TEXT
      );

      INSERT INTO league_transactions_v37 (
        reference, guild_id, kind, actor_user_id, payload_json, status,
        announcement_id, error_message, created_at, updated_at, reconciliation_alerted_at
      )
      SELECT
        reference, guild_id, kind, actor_user_id, payload_json, status,
        announcement_id, error_message, created_at, updated_at, reconciliation_alerted_at
      FROM league_transactions;

      DROP TABLE league_transactions;
      ALTER TABLE league_transactions_v37 RENAME TO league_transactions;
      CREATE INDEX idx_league_transactions_guild_status
        ON league_transactions (guild_id, status, created_at);

      CREATE UNIQUE INDEX league_reinstatement_source ON league_transactions
        (guild_id, json_extract(payload_json, '$.plan.reinstatement.source.reference'))
        WHERE kind='reinstatement' AND status <> 'failed';
      CREATE TABLE league_reinstatement_reviews (
        token TEXT PRIMARY KEY, guild_id TEXT NOT NULL, actor_user_id TEXT NOT NULL,
        payload_json TEXT NOT NULL, expires_at TEXT NOT NULL,
        cancelled INTEGER NOT NULL DEFAULT 0, job_reference TEXT
      );
    `,
  },
  {
    id: 38,
    name: 'league_off_season',
    sql: `
      -- No row means the league has never been closed through Rat: rosters are connected.
      CREATE TABLE league_season_state (
        guild_id TEXT PRIMARY KEY,
        phase TEXT NOT NULL CHECK (phase IN ('active', 'off-season')),
        season_number INTEGER NOT NULL,
        public_spreadsheet_id TEXT NOT NULL,
        started_at TEXT,
        changed_by TEXT NOT NULL,
        changed_at TEXT NOT NULL
      );
      -- An admin's statement that an interrupted player change was checked by hand. The change itself is kept as it was.
      CREATE TABLE league_transaction_checks (
        reference TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        checked_by TEXT NOT NULL,
        checked_at TEXT NOT NULL
      );
      CREATE TABLE league_season_previews (
        guild_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('clear-rosters', 'remove-roles', 'start')),
        approval_reference TEXT NOT NULL,
        plan_json TEXT NOT NULL CHECK (json_valid(plan_json)),
        created_at TEXT NOT NULL,
        PRIMARY KEY (guild_id, actor_user_id, kind)
      );
    `,
  },
];
