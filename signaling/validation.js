export function cleanText(value, max = 80) {
  return String(value ?? '').replace(/<[^>]*>/g, '').trim().slice(0, max);
}

export function isValidUsername(value) {
  return /^[a-zA-Z0-9_]{3,24}$/.test(String(value ?? ''));
}

export function isValidEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  if (email.length > 254 || !email.includes('@')) return false;
  
  // No consecutive dots, no dot at start/end of local part
  if (/\.\./.test(email) || /^\./.test(email) || /@\./.test(email)) return false;
  
  // RFC 5322 simplified pattern - requires at least one dot in domain
  const pattern = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
  return pattern.test(email) && email.split('@')[1].includes('.');
}

export function isValidRoom(value) {
  return /^[a-zA-Z0-9_-]{2,48}$/.test(String(value ?? ''));
}

export function validatePassword(value) {
  const password = String(value ?? '');
  // Минимум 10 символов, максимум 128
  if (password.length < 10 || password.length > 128) return false;
  
  // Проверка на распространённые слабые пароли
  const weak = ['password123', 'qwerty1234', '1234567890', 'password12'];
  if (weak.some(w => password.toLowerCase() === w)) return false;
  
  return true;
}

export function sanitizeInput(value, maxLength = 1000) {
  return String(value ?? '')
    .replace(/[\x00-\x1F\x7F]/g, '') // Удаляем control characters
    .trim()
    .slice(0, maxLength);
}
