CREATE TABLE `rate_limits` (
	`key` text PRIMARY KEY NOT NULL,
	`window_start` integer NOT NULL,
	`count` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `webauthn_challenges` (
	`id_hash` text PRIMARY KEY NOT NULL,
	`challenge` text NOT NULL,
	`purpose` text NOT NULL,
	`user_id` text,
	`display_name` text,
	`bootstrap` integer DEFAULT false NOT NULL,
	`expires_at` integer NOT NULL,
	CONSTRAINT "webauthn_challenges_purpose_check" CHECK("purpose" in ('register', 'login'))
);
--> statement-breakpoint
CREATE INDEX `webauthn_challenges_expires_idx` ON `webauthn_challenges` (`expires_at`);--> statement-breakpoint
CREATE INDEX `recovery_codes_code_hash_idx` ON `recovery_codes` (`code_hash`);