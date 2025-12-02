import { BotFormData, TOKEN } from "../types";

const apiURL = "http://home.example.net:8080"


export const addBot = async (botData: BotFormData, token: TOKEN): Promise<boolean> => {
  try {
    const res = await fetch(`${apiURL}/bots/new`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token || ""}`,
      },
      body: JSON.stringify(botData),
    });
    return res.ok;
  } catch (err) {
    console.error("Add bot failed:", err);
    return false;
  }
};

export const uploadJson = async (jsonData: string, token: TOKEN): Promise<boolean> => {
  try {
    console.log("Uploading JSON data:", jsonData);
    const res = await fetch(`${apiURL}/user/upCred`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token || ""}`,
      },
      body: jsonData,
    });
    console.log("Upload response:", res);
    return res.ok;
  } catch (err) {
    console.error("Upload JSON failed:", err);
    return false;
  }
};

export const deleteBot = async (botId: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await fetch(`${apiURL}/bots/delete?botId=${botId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token || ""}`,
      }
    });
    return res.ok;
  } catch (err) {
    console.error("Add bot failed:", err);
    return false;
  }
};

export const toggleBot = async (botId: string, toggle: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await fetch(`${apiURL}/bots/${toggle}?botId=${botId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token || ""}`,
      }
    });
    return res.ok;
  } catch (err) {
    console.error("Add bot failed:", err);
    return false;
  }
};

export const removeUser = async (botId: string, username: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await fetch(`${apiURL}/bots/addUser?botId=${botId}&username=${username}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token || ""}`,
      }
    });
    return res.ok;
  } catch (err) {
    console.error("Add bot failed:", err);
    return false;
  }
};

export const addUser = async (botId: string, username: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await fetch(`${apiURL}/bots/addUser?botId=${botId}&username=${username}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token || ""}`,
      }
    });
    return res.ok;
  } catch (err) {
    console.error("Add bot failed:", err);
    return false;
  }
};