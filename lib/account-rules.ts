/** The rules for new account details, shared by the server and the forms. */
const MIN_NAME_LENGTH = 4;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 72; // bcrypt ignores everything after this.
const MAX_EMAIL_LENGTH = 254; // The longest address that can receive email.

// No spaces, no characters that could turn one address into a list, and no
// control characters, which the mail library would silently remove.
const EMAIL =
  /^[^\s\p{Cc}@,;:<>()[\]"\\]+@[^\s\p{Cc}@,;:<>()[\]"\\]+\.[^\s\p{Cc}@,;:<>()[\]"\\]+$/u;

/**
 * The form in which every email is saved and compared. Only A-Z change: other
 * letters can turn into different ones, and so into another person's address.
 */
export function normalizeEmail(email: string) {
  return email.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function isValidEmail(email: string) {
  return email.length <= MAX_EMAIL_LENGTH && EMAIL.test(email);
}

export function isNameTooShort(name: string) {
  return name.trim().length < MIN_NAME_LENGTH;
}

export function isPasswordTooShort(password: string) {
  return password.length < MIN_PASSWORD_LENGTH;
}

export function isPasswordTooLong(password: string) {
  return new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES;
}
