ALTER TABLE `progress` ADD `chapter_index` integer;--> statement-breakpoint
ALTER TABLE `progress` ADD `chapter_count` integer;--> statement-breakpoint
ALTER TABLE `progress` ADD `page_count` integer;--> statement-breakpoint
ALTER TABLE `progress` DROP COLUMN `percentage`;