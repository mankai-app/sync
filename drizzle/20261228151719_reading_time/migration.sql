CREATE TABLE `reading_time` (
	`account` text NOT NULL,
	`plugin_id` text NOT NULL,
	`revision` integer NOT NULL,
	`datetime` integer NOT NULL,
	`deleted` integer NOT NULL,
	`manga_id` text NOT NULL,
	`hour` integer NOT NULL,
	`duration` integer,
	CONSTRAINT `reading_time_pk` PRIMARY KEY(`account`, `plugin_id`, `manga_id`, `hour`)
);
--> statement-breakpoint
ALTER TABLE `accounts` ADD `reading_time_clear_datetime` integer;--> statement-breakpoint
ALTER TABLE `accounts` ADD `reading_time_clear_revision` integer;--> statement-breakpoint
CREATE INDEX `reading_time_sync` ON `reading_time` (`account`,`revision`);