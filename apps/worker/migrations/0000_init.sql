CREATE TABLE `applied_ops` (
	`user_id` text NOT NULL,
	`op_id` text NOT NULL,
	`applied_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`user_id`, `op_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `episodes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`show_id` integer NOT NULL,
	`tvmaze_id` integer NOT NULL,
	`season` integer NOT NULL,
	`number` integer NOT NULL,
	`name` text,
	`air_date` text,
	`airstamp` text,
	`air_precision` text NOT NULL,
	`aired_at` integer,
	`runtime` integer,
	`is_special` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`show_id`) REFERENCES `shows`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "episodes_air_precision_check" CHECK("air_precision" in ('exact', 'date', 'none'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `episodes_tvmaze_id_unique` ON `episodes` (`tvmaze_id`);--> statement-breakpoint
CREATE INDEX `episodes_show_idx` ON `episodes` (`show_id`,`season`,`number`);--> statement-breakpoint
CREATE INDEX `episodes_aired_at_idx` ON `episodes` (`aired_at`);--> statement-breakpoint
CREATE TABLE `job_state` (
	`job` text PRIMARY KEY NOT NULL,
	`cursor` text,
	`last_success_at` integer,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`last_self_alert_at` integer
);
--> statement-breakpoint
CREATE TABLE `passkeys` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`public_key` text NOT NULL,
	`sign_count` integer DEFAULT 0 NOT NULL,
	`transports` text,
	`nickname` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`last_used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `passkeys_credential_id_unique` ON `passkeys` (`credential_id`);--> statement-breakpoint
CREATE INDEX `passkeys_user_idx` ON `passkeys` (`user_id`);--> statement-breakpoint
CREATE TABLE `recovery_codes` (
	`user_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`used_at` integer,
	PRIMARY KEY(`user_id`, `code_hash`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`id_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`user_agent` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sessions_user_idx` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `shows` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tvmaze_id` integer NOT NULL,
	`tvdb_id` integer,
	`imdb_id` text,
	`trakt_id` integer,
	`name` text NOT NULL,
	`status` text,
	`network_country` text,
	`network_time_zone` text,
	`poster_url` text,
	`background_url` text,
	`catalog_updated_at` integer,
	`refreshed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `shows_tvmaze_id_unique` ON `shows` (`tvmaze_id`);--> statement-breakpoint
CREATE TABLE `tracked_shows` (
	`user_id` text NOT NULL,
	`show_id` integer NOT NULL,
	`status` text NOT NULL,
	`added_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`status_changed_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`user_id`, `show_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`show_id`) REFERENCES `shows`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "tracked_shows_status_check" CHECK("status" in ('watching', 'plan_to_watch', 'paused', 'dropped'))
);
--> statement-breakpoint
CREATE INDEX `tracked_shows_show_idx` ON `tracked_shows` (`show_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`display_name` text NOT NULL,
	`time_zone` text DEFAULT 'America/Argentina/Buenos_Aires' NOT NULL,
	`locale` text DEFAULT 'es-AR' NOT NULL,
	`quiet_start` text DEFAULT '00:00' NOT NULL,
	`quiet_end` text DEFAULT '08:00' NOT NULL,
	`digest_enabled` integer DEFAULT true NOT NULL,
	`channels` text DEFAULT '["telegram"]' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_states` (
	`user_id` text NOT NULL,
	`episode_id` integer NOT NULL,
	`watched` integer NOT NULL,
	`first_watched_at` integer,
	`changed_at` integer NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`user_id`, `episode_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "watch_states_source_check" CHECK("source" in ('app', 'telegram', 'trakt', 'import'))
);
--> statement-breakpoint
CREATE INDEX `watch_states_episode_idx` ON `watch_states` (`episode_id`);