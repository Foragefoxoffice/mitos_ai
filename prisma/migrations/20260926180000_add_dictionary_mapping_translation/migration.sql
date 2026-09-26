-- Hindi (and later other languages) in-text keyword positions: one row per
-- ai_dictionary_mapping per language. Purely additive — new table only.
CREATE TABLE `ai_dictionary_mapping_translation` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `mappingId` INTEGER NOT NULL,
    `languageId` INTEGER NOT NULL,
    `surfaceText` VARCHAR(255) NULL,
    `matchMethod` VARCHAR(20) NOT NULL,
    `questionHash` VARCHAR(64) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ai_dictionary_mapping_translation_languageId_matchMethod_idx`(`languageId`, `matchMethod`),
    UNIQUE INDEX `ai_dictionary_mapping_translation_mappingId_languageId_key`(`mappingId`, `languageId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ai_dictionary_mapping_translation` ADD CONSTRAINT `ai_dictionary_mapping_translation_mappingId_fkey` FOREIGN KEY (`mappingId`) REFERENCES `ai_dictionary_mapping`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ai_dictionary_mapping_translation` ADD CONSTRAINT `ai_dictionary_mapping_translation_languageId_fkey` FOREIGN KEY (`languageId`) REFERENCES `ai_language`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
