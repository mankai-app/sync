DROP TABLE `manga_snapshots`;
--> statement-breakpoint
CREATE TABLE `manga_snapshots` (
	`account` text NOT NULL,
	`plugin_id` text NOT NULL,
	`manga_id` text NOT NULL,
	`data` text NOT NULL,
	CONSTRAINT `manga_snapshots_pk` PRIMARY KEY(`account`, `plugin_id`, `manga_id`)
);
