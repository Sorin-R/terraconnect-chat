import * as Notifications from "expo-notifications";
import { router, Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef } from "react";
import { ActivityIndicator, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { AuthProvider, useAuth } from "@/lib/auth";
import { colors } from "@/lib/format";
import { InboxProvider } from "@/lib/inbox";
import { LockGate } from "@/lib/lock";
import { handleQuickReply, registerPush } from "@/lib/push";

function openFromNotification(r: Notifications.NotificationResponse | null) {
  const id = r?.notification.request.content.data?.conversationId;
  if (typeof id === "string") router.push({ pathname: "/chat/[id]", params: { id } });
}

function Root() {
  const { ready, session, workspaceId } = useAuth();
  const signedIn = !!session;
  const last = Notifications.useLastNotificationResponse();

  // Register this phone for pushes whenever an agent is signed in.
  useEffect(() => {
    if (signedIn && workspaceId) void registerPush();
  }, [signedIn, workspaceId]);

  // Tapping a notification opens that chat; "Reply" sends without opening the app. Each response counts once.
  const handled = useRef<Notifications.NotificationResponse | null>(null);
  useEffect(() => {
    if (!ready || !signedIn || !last || handled.current === last) return;
    handled.current = last;
    void handleQuickReply(last).then((replied) => {
      if (!replied && last.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER) openFromNotification(last);
      Notifications.clearLastNotificationResponseAsync().catch(() => {});
    });
  }, [last, ready, signedIn]);

  if (!ready)
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: colors.header }}>
        <ActivityIndicator color="#fff" />
      </View>
    );

  const stack = (
    <Stack screenOptions={{ headerStyle: { backgroundColor: colors.header }, headerTintColor: "#fff", headerTitleStyle: { fontWeight: "600" } }}>
      <Stack.Protected guard={!signedIn}>
        <Stack.Screen name="login" options={{ headerShown: false }} />
      </Stack.Protected>
      <Stack.Protected guard={signedIn}>
        <Stack.Screen name="index" options={{ title: "Chats" }} />
        <Stack.Screen name="chat/[id]" options={{ headerShown: false }} />
        <Stack.Screen name="visitor/[id]" options={{ title: "Visitor details" }} />
        <Stack.Screen name="settings" options={{ title: "Settings" }} />
      </Stack.Protected>
    </Stack>
  );
  return signedIn ? <InboxProvider>{stack}</InboxProvider> : stack;
}

export default function Layout() {
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <AuthProvider>
        <LockGate>
          <Root />
        </LockGate>
      </AuthProvider>
    </SafeAreaProvider>
  );
}
