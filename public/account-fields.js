export const loginMethods = Object.freeze([
  ['unknown', '未记录'], ['google', 'Google'], ['github', 'GitHub'], ['microsoft', 'Microsoft'],
  ['apple', 'Apple'], ['email', '邮箱'], ['phone', '手机号'], ['wechat', '微信'], ['qq', 'QQ'], ['other', '其他'],
]);
export function loginMethodLabel(method) { return loginMethods.find(([value]) => value === method)?.[1] || '未记录'; }
