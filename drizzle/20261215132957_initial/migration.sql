CREATE TABLE `accounts` (
	`account` text PRIMARY KEY,
	`revision` integer DEFAULT 0 NOT NULL,
	`progress_clear_datetime` integer,
	`progress_clear_revision` integer
);
--> statement-breakpoint
CREATE TABLE `browsableplugins` (
	`account` text NOT NULL,
	`plugin_id` text NOT NULL,
	`revision` integer NOT NULL,
	`datetime` integer NOT NULL,
	`deleted` integer NOT NULL,
	`data` text,
	`type` text,
	CONSTRAINT `browsableplugins_pk` PRIMARY KEY(`account`, `plugin_id`)
);
--> statement-breakpoint
CREATE TABLE `collections` (
	`account` text NOT NULL,
	`plugin_id` text NOT NULL,
	`revision` integer NOT NULL,
	`datetime` integer NOT NULL,
	`deleted` integer NOT NULL,
	`id` text NOT NULL,
	`name` text,
	`icon` text,
	CONSTRAINT `collections_pk` PRIMARY KEY(`account`, `id`)
);
--> statement-breakpoint
CREATE TABLE `manga_snapshots` (
	`plugin_id` text NOT NULL,
	`manga_id` text NOT NULL,
	`data` text NOT NULL,
	CONSTRAINT `manga_snapshots_pk` PRIMARY KEY(`plugin_id`, `manga_id`)
);
--> statement-breakpoint
CREATE TABLE `plugins` (
	`account` text NOT NULL,
	`plugin_id` text NOT NULL,
	`revision` integer NOT NULL,
	`datetime` integer NOT NULL,
	`deleted` integer NOT NULL,
	`url` text,
	`type` text,
	CONSTRAINT `plugins_pk` PRIMARY KEY(`account`, `plugin_id`)
);
--> statement-breakpoint
CREATE TABLE `progress` (
	`account` text NOT NULL,
	`plugin_id` text NOT NULL,
	`revision` integer NOT NULL,
	`datetime` integer NOT NULL,
	`deleted` integer NOT NULL,
	`manga_id` text NOT NULL,
	`chapter_id` text,
	`chapter_title` text,
	`page` integer,
	CONSTRAINT `progress_pk` PRIMARY KEY(`account`, `plugin_id`, `manga_id`)
);
--> statement-breakpoint
CREATE TABLE `saved_manga` (
	`account` text NOT NULL,
	`plugin_id` text NOT NULL,
	`revision` integer NOT NULL,
	`datetime` integer NOT NULL,
	`deleted` integer NOT NULL,
	`manga_id` text NOT NULL,
	`collection_id` text,
	`updates` integer,
	`latest_chapter` text,
	CONSTRAINT `saved_manga_pk` PRIMARY KEY(`account`, `plugin_id`, `manga_id`)
);
--> statement-breakpoint
CREATE INDEX `browsableplugins_sync` ON `browsableplugins` (`account`,`revision`);--> statement-breakpoint
CREATE INDEX `collections_sync` ON `collections` (`account`,`revision`);--> statement-breakpoint
CREATE INDEX `plugins_sync` ON `plugins` (`account`,`revision`);--> statement-breakpoint
CREATE INDEX `progress_sync` ON `progress` (`account`,`revision`);--> statement-breakpoint
CREATE INDEX `saved_manga_sync` ON `saved_manga` (`account`,`revision`);