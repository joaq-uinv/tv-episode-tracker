CREATE TABLE `sync_issues` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`external_ref` text NOT NULL,
	`details` text NOT NULL,
	`created_at` integer NOT NULL,
	`resolved_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "sync_issues_kind_check" CHECK("kind" in ('show_not_matched', 'episode_not_matched'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_issues_ref_idx` ON `sync_issues` (`user_id`,`kind`,`external_ref`);--> statement-breakpoint
CREATE TABLE `trakt_import_shows` (
	`user_id` text NOT NULL,
	`trakt_show_id` integer NOT NULL,
	`show_id` integer,
	`title` text NOT NULL,
	`year` integer,
	`external_ids` text NOT NULL,
	`watched` text NOT NULL,
	`match` text DEFAULT 'pending' NOT NULL,
	`history_page` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`failed_at_units` integer,
	`failing_since` integer,
	PRIMARY KEY(`user_id`, `trakt_show_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`show_id`) REFERENCES `shows`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "trakt_import_shows_match_check" CHECK("match" in ('pending', 'matched', 'not_matched'))
);
--> statement-breakpoint
CREATE TABLE `trakt_imports` (
	`user_id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`cursor` text,
	`pass_activities_at` text,
	`pass_item_count` integer,
	`shows_total` integer DEFAULT 0 NOT NULL,
	`shows_done` integer DEFAULT 0 NOT NULL,
	`started_at` integer NOT NULL,
	`ready_at` integer,
	`units_ok` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "trakt_imports_kind_check" CHECK("kind" in ('import', 'reimport')),
	CONSTRAINT "trakt_imports_status_check" CHECK("status" in ('running', 'ready', 'confirmed', 'cancelled', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `trakt_imports_ready_idx` ON `trakt_imports` (`status`,`ready_at`);--> statement-breakpoint
CREATE TABLE `trakt_outbox` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`episode_id` integer NOT NULL,
	`action` text NOT NULL,
	`changed_at` integer NOT NULL,
	`watched_at` integer,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer,
	`last_error` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "trakt_outbox_action_check" CHECK("action" in ('add', 'remove')),
	CONSTRAINT "trakt_outbox_status_check" CHECK("status" in ('pending', 'done', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `trakt_outbox_user_status_idx` ON `trakt_outbox` (`user_id`,`status`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `trakt_outbox_user_episode_idx` ON `trakt_outbox` (`user_id`,`episode_id`);--> statement-breakpoint
ALTER TABLE `trakt_accounts` ADD `history_cursor` integer;--> statement-breakpoint
ALTER TABLE `trakt_accounts` ADD `last_reconcile_at` integer;