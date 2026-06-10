import { BotFormData } from "../types";

interface validationResult {
  isValid: boolean;
  invalidFields: string[];
}

export const validateBotForm = (form: BotFormData): validationResult => {
  const { ip: ip, port: port, steam: steam, token: token } = form;
  const invalidFields: string[] = [];
  if (!(/^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every(o => +o >= 0 && +o <= 255))) invalidFields.push('IP');
  if (!(/^\d+$/.test(port) && +port > 0 && +port <= 65535)) invalidFields.push('Port');
  if (!/^7656\d{13}$/.test(steam)) invalidFields.push('SteamID');
  if (!/^-?\d{6,11}$/.test(token)) invalidFields.push('Token');
  return {
    isValid: invalidFields.length === 0,
    invalidFields
  };
};