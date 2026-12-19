CREATE TABLE `episode_air_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`episode_id` integer NOT NULL,
	`previous_aired_at` integer,
	`new_aired_at` integer,
	`detected_at` integer NOT NULL,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `episode_air_history_episode_idx` ON `episode_air_history` (`episode_id`);--> statement-breakpoint
CREATE INDEX `episode_air_history_detected_idx` ON `episode_air_history` (`detected_at`);