DROP INDEX `alerts_user_idx`;--> statement-breakpoint
CREATE INDEX `alerts_user_kind_idx` ON `alerts` (`user_id`,`kind`,`created_at`);