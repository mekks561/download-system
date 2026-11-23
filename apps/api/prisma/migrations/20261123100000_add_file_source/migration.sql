-- AlterTable: files 增加来源域与来源任务 id，用于下载/上传登记与幂等
ALTER TABLE `files`
  ADD COLUMN `source` ENUM('download', 'upload') NOT NULL DEFAULT 'download',
  ADD COLUMN `source_id` INTEGER NULL;

-- CreateIndex: 同一来源任务只允许一条 File 行（MySQL 允许多个 NULL）
CREATE UNIQUE INDEX `files_source_source_id_key` ON `files`(`source`, `source_id`);
