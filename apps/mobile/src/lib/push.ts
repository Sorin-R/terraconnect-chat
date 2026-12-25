import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { api, errorText, newClientId, SIGN_OUT_TIMEOUT_MS } from "./api";

/** The chat the agent has open right now: no banner for messages in it. */
let openConversationId: string | null = null;
export function setOpenConversation(id: string | null) {
  openConversationId = id;
}

Notifications.setNotificationHandler({
  handleNotification: async (n) => {
    const showBanner = n.request.content.data?.conversationId !== openConversationId;
    return { shouldShowBanner: showBanner, shouldShowList: true, shouldPlaySound: showBanner, shouldSetBadge: true };
  },
});

let registeredToken: string | null = null;

const projectId = () => (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId ?? Constants.easConfig?.projectId;

type PushResult = { ok: true } | { ok: false; reason: string };

/** Asks for permission and registers this phone for pushes. Returns a reason when it could not. Never throws. */
export async function registerPush(): Promise<PushResult> {
  try {
    return await register();
  } catch (e) {
    return { ok: false, reason: errorText(e, "Could not register for notifications.") };
  }
}

async function register(): Promise<PushResult> {
  if (Platform.OS === "android") {
    await Notifications.setNotificationChannelAsync("messages", {
      name: "New messages",
      importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 200, 120, 200],
      lightColor: "#25d366",
    });
    await Notifications.setNotificationChannelAsync("alerts", {
      name: "Chats that need a person",
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 400, 200, 400],
      lightColor: "#d93025",
    });
  }
  await Notifications.setNotificationCategoryAsync("message", [
    {
      identifier: "reply",
      buttonTitle: "Reply",
      textInput: { submitButtonTitle: "Send", placeholder: "Type a reply" },
      options: { opensAppToForeground: false },
    },
  ]);
  if (!Device.isDevice) return { ok: false, reason: "Notifications only work on a real phone." };

  const allowed = (await Notifications.getPermissionsAsync()).granted || (await Notifications.requestPermissionsAsync()).granted;
  if (!allowed) return { ok: false, reason: "Notifications are turned off for this app in your phone settings." };

  const id = projectId();
  if (!id) return { ok: false, reason: "This build has no EAS project id yet." };
  const { data: token } = await Notifications.getExpoPushTokenAsync({ projectId: id });
  await api("/devices", {
    method: "POST",
    body: { token, platform: Platform.OS === "ios" ? "ios" : "android", appVersion: Constants.expoConfig?.version },
  });
  registeredToken = token;
  return { ok: true };
}

/** This phone's push address, also when it was registered the last time the app ran and not yet this time. */
async function pushToken(): Promise<string | null> {
  if (registeredToken) return registeredToken;
  const id = projectId();
  if (!id || !Device.isDevice || !(await Notifications.getPermissionsAsync()).granted) return null;
  return (await Notifications.getExpoPushTokenAsync({ projectId: id })).data;
}

/** On sign-out the phone stops getting this account's notifications. */
export async function unregisterPush(): Promise<void> {
  try {
    const token = await pushToken();
    if (token) await api("/devices", { method: "DELETE", body: { token }, timeoutMs: SIGN_OUT_TIMEOUT_MS });
  } catch {
    /* offline: the next sign-in on this phone takes its registration over */
  }
  registeredToken = null;
  await Notifications.dismissAllNotificationsAsync().catch(() => {});
  await Notifications.setBadgeCountAsync(0).catch(() => {});
}

/** The "Reply" button on a notification sends straight from the notification. Returns true if it handled the response. */
export async function handleQuickReply(r: Notifications.NotificationResponse): Promise<boolean> {
  if (r.actionIdentifier !== "reply") return false;
  const conversationId = r.notification.request.content.data?.conversationId as string | undefined;
  const body = r.userText?.trim();
  if (!conversationId || !body) return true;
  try {
    await api(`/conversations/${conversationId}/messages`, { method: "POST", body: { body, clientId: newClientId() } });
  } catch {
    await Notifications.scheduleNotificationAsync({
      content: { title: "Reply not sent", body: `Open the chat to send it again: ${body}`, data: { conversationId } },
      trigger: null,
    }).catch(() => {});
  }
  return true;
}
