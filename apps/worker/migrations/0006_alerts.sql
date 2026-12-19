CREATE TABLE `alert_episodes` (
	`alert_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`episode_id` integer NOT NULL,
	`kind` text NOT NULL,
	PRIMARY KEY(`alert_id`, `episode_id`),
	FOREIGN KEY (`alert_id`) REFERENCES `alerts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "alert_episodes_kind_check" CHECK("kind" in ('new_episode', 'postponement', 'digest', 'system'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `alert_episodes_new_episode_unique` ON `alert_episodes` (`user_id`,`episode_id`,`kind`) WHERE kind = 'new_episode';--> statement-breakpoint
CREATE INDEX `alert_episodes_episode_idx` ON `alert_episodes` (`episode_id`);--> statement-breakpoint
CREATE TABLE `alerts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`channel` text DEFAULT 'telegram' NOT NULL,
	`deliver_after` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`sent_at` integer,
	`external_message_id` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "alerts_kind_check" CHECK("kind" in ('new_episode', 'postponement', 'digest', 'system')),
	CONSTRAINT "alerts_status_check" CHECK("status" in ('pending', 'sent', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `alerts_due_idx` ON `alerts` (`status`,`deliver_after`);--> statement-breakpoint
CREATE INDEX `alerts_user_idx` ON `alerts` (`user_id`);--> statement-breakpoint
ALTER TABLE `episodes` ADD `listed_at` integer;