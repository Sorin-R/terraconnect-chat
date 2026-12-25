import { useEffect, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { errorText, savedServer } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { colors } from "@/lib/format";

export default function Login() {
  const { signIn } = useAuth();
  const [server, setServer] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void savedServer().then((s) => setServer((cur) => cur || s.replace(/^https:\/\//, "")));
  }, []);

  async function submit() {
    if (!server.trim()) return setError("Enter your chat server address.");
    if (!email.trim() || !password) return setError("Enter your email and password.");
    setBusy(true);
    setError(null);
    try {
      await signIn(server, email.trim(), password);
    } catch (e) {
      setError(errorText(e, "Sign-in failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={styles.page}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.center}>
        <Text style={styles.logo}>Terraconnect</Text>
        <Text style={styles.subtitle}>Support inbox</Text>
        <View style={styles.card}>
          <Text style={styles.label}>Chat server</Text>
          <TextInput
            style={styles.input}
            placeholder="chat.yourcompany.com"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            textContentType="URL"
            value={server}
            onChangeText={setServer}
          />
          <TextInput
            style={styles.input}
            placeholder="Email"
            autoCapitalize="none"
            autoComplete="email"
            keyboardType="email-address"
            textContentType="username"
            value={email}
            onChangeText={setEmail}
          />
          <TextInput
            style={styles.input}
            placeholder="Password"
            secureTextEntry
            autoComplete="current-password"
            textContentType="password"
            value={password}
            onChangeText={setPassword}
            onSubmitEditing={() => void submit()}
            returnKeyType="go"
          />
          {error && <Text style={styles.error}>{error}</Text>}
          <Pressable style={[styles.button, busy && { opacity: 0.6 }]} onPress={() => void submit()} disabled={busy}>
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>Sign in</Text>}
          </Pressable>
          <Text style={styles.hint}>Use the address and account of your chat console (the address without /app).</Text>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.header },
  center: { flex: 1, justifyContent: "center", padding: 24 },
  logo: { color: "#fff", fontSize: 32, fontWeight: "700", textAlign: "center" },
  subtitle: { color: "#d1f4ec", fontSize: 16, textAlign: "center", marginBottom: 32 },
  card: { backgroundColor: "#fff", borderRadius: 16, padding: 20, gap: 12 },
  label: { color: colors.muted, fontSize: 13, marginBottom: -6 },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16 },
  error: { color: colors.danger },
  button: { backgroundColor: colors.header, borderRadius: 24, paddingVertical: 14, alignItems: "center" },
  buttonText: { color: "#fff", fontWeight: "700", fontSize: 16 },
  hint: { color: colors.muted, fontSize: 13, textAlign: "center" },
});
