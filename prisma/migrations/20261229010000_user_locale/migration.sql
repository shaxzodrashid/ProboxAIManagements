ALTER TABLE "User"
  ADD COLUMN "locale" TEXT CHECK ("locale" IN ('en', 'ru', 'uz'));
