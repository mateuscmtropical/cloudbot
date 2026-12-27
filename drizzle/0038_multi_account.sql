CREATE TABLE `provider_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`label` text NOT NULL,
	`method` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `provider_accounts_provider` ON `provider_accounts` (`provider`);--> statement-breakpoint
ALTER TABLE `connected_apps` ADD `catalog_name` text;--> statement-breakpoint
ALTER TABLE `connected_apps` ADD `account_label` text;