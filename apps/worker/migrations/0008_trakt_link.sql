CREATE TABLE `trakt_accounts` (
	`user_id` text PRIMARY KEY NOT NULL,
	`trakt_user_uuid` text NOT NULL,
	`trakt_user_slug` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`redirect_uri` text NOT NULL,
	`sync_started_at` integer,
	`access_token_enc` text NOT NULL,
	`refresh_token_enc` text NOT NULL,
	`expires_at` integer NOT NULL,
	`linked_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "trakt_accounts_status_check" CHECK("status" in ('active', 'needs_relink'))
);
--> statement-breakpoint
CREATE TABLE `trakt_oauth_states` (
	`state_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`code_verifier_enc` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `trakt_oauth_states_user_idx` ON `trakt_oauth_states` (`user_id`);--> statement-breakpoint
CREATE INDEX `trakt_oauth_states_expires_idx` ON `trakt_oauth_states` (`expires_at`);