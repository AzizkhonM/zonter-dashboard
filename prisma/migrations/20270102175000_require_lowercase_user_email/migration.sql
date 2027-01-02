-- Accounts are found by their exact email, so A-Z must never be saved in it.
-- COLLATE "C" limits lower() to A-Z, like normalizeEmail() in the app.
-- Changes no data: if an account breaks the rule, this fails and adds nothing.
ALTER TABLE "User"
ADD CONSTRAINT "User_email_lowercase_check"
CHECK ("email" = lower("email" COLLATE "C"));
