import { DrawerContentScrollView } from "@react-navigation/drawer";
import { useRouter } from "expo-router";
import { Drawer } from "expo-router/drawer";
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from "react-native";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Typography } from "@/components/ui/Typography";
import { colors, radius, spacing } from "@/constants/theme";
import { useAuthStore } from "@/stores/auth-store";
import { useGroupsStore } from "@/stores/groups-store";

const ROLE_LABELS: Record<string, string> = {
  admin: "Admin",
  teacher: "Teacher",
  student: "Student",
};

// Hues mirror the web role colors (components/manage/UsersTable.tsx ROLE_COLORS):
// admin = amber/orange, teacher = green, student = purple.
const ROLE_TONES: Record<string, "purple" | "green" | "orange"> = {
  admin: "orange",
  teacher: "green",
  student: "purple",
};

function CustomDrawerContent() {
  const router = useRouter();
  const { user, logout, deleteAccount } = useAuthStore();
  const { groups, selectedGroupId, isLoading, selectGroup } = useGroupsStore();

  const handleLogout = async () => {
    await logout();
    router.replace("/(auth)/login");
  };

  const handleDeleteAccount = () => {
    Alert.alert(
      "Delete account",
      "This permanently deletes your account and all your data. This cannot be undone.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            try {
              await deleteAccount();
              router.replace("/(auth)/login");
            } catch (e: any) {
              Alert.alert("Could not delete account", e?.message ?? "Please try again.");
            }
          },
        },
      ],
    );
  };

  return (
    <DrawerContentScrollView style={styles.drawer} contentContainerStyle={styles.drawerContent}>
      <View style={styles.header}>
        <Typography variant="titleLg" style={styles.appName}>
          Concerto
        </Typography>
        <View style={styles.userRow}>
          <Typography variant="body" tone="secondary" numberOfLines={1} style={styles.userName}>
            {user?.name}
          </Typography>
          {user?.role ? (
            <Badge
              label={ROLE_LABELS[user.role] ?? user.role}
              tone={ROLE_TONES[user.role] ?? "neutral"}
            />
          ) : null}
        </View>
      </View>

      <View style={styles.section}>
        <Typography variant="overline" tone="tertiary" style={styles.sectionTitle}>
          Groups
        </Typography>
        {isLoading ? (
          <ActivityIndicator color={colors.accentPurple} style={{ marginTop: spacing.md }} />
        ) : (
          groups.map((group) => {
            const active = group.id === selectedGroupId;
            return (
              <Pressable
                key={group.id}
                style={[styles.groupItem, active && styles.groupItemActive]}
                onPress={() => selectGroup(group.id)}
              >
                <Typography
                  variant="body"
                  tone={active ? "primary" : "secondary"}
                  weight="medium"
                  numberOfLines={1}
                  style={active ? styles.groupItemTextActive : undefined}
                >
                  {group.name}
                </Typography>
              </Pressable>
            );
          })
        )}
      </View>

      <View style={styles.section}>
        <Pressable style={styles.navItem} onPress={() => router.navigate("/(main)/meetings")}>
          <Typography variant="body" weight="medium">
            Meetings
          </Typography>
        </Pressable>
        <Pressable style={styles.navItem} onPress={() => router.navigate("/(main)/audio")}>
          <Typography variant="body" weight="medium">
            Audio
          </Typography>
        </Pressable>
        <Pressable style={styles.navItem} onPress={() => router.navigate("/(main)/files")}>
          <Typography variant="body" weight="medium">
            Files
          </Typography>
        </Pressable>
        <Pressable style={styles.navItem} onPress={() => router.navigate("/(main)/calendar")}>
          <Typography variant="body" weight="medium">
            Calendar
          </Typography>
        </Pressable>
      </View>

      <View style={styles.footer}>
        <Button title="Sign Out" onPress={handleLogout} variant="ghost" size="sm" />
        <Button title="Delete Account" onPress={handleDeleteAccount} variant="danger" size="sm" />
      </View>
    </DrawerContentScrollView>
  );
}

export default function MainLayout() {
  return (
    <Drawer
      drawerContent={() => <CustomDrawerContent />}
      screenOptions={{
        headerStyle: { backgroundColor: colors.bgSecondary },
        headerTintColor: colors.textPrimary,
        headerTitleStyle: { fontFamily: "DMSans_600SemiBold" },
        drawerStyle: { backgroundColor: colors.bgPrimary },
      }}
    >
      <Drawer.Screen name="meetings" options={{ title: "Meetings" }} />
      <Drawer.Screen name="audio" options={{ title: "Audio" }} />
      <Drawer.Screen name="files" options={{ title: "Files" }} />
      <Drawer.Screen name="calendar" options={{ title: "Calendar" }} />
      <Drawer.Screen
        name="meeting"
        options={{
          title: "Meeting",
          headerShown: false,
          drawerItemStyle: { display: "none" },
          swipeEnabled: false,
        }}
      />
      <Drawer.Screen
        name="meeting-webview"
        options={{
          title: "Meeting",
          headerShown: false,
          drawerItemStyle: { display: "none" },
          swipeEnabled: false,
        }}
      />
      <Drawer.Screen
        name="meeting-detail"
        options={{
          title: "Meeting",
          drawerItemStyle: { display: "none" },
        }}
      />
    </Drawer>
  );
}

const styles = StyleSheet.create({
  drawer: {
    backgroundColor: colors.bgPrimary,
  },
  drawerContent: {
    flex: 1,
    paddingHorizontal: spacing.lg,
  },
  header: {
    paddingVertical: spacing.xl,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
    marginBottom: spacing.lg,
  },
  appName: {
    color: colors.accentPurple,
    marginBottom: spacing.xs,
  },
  userRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  userName: {
    flexShrink: 1,
  },
  section: {
    marginBottom: spacing.xl,
  },
  sectionTitle: {
    marginBottom: spacing.sm,
  },
  groupItem: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    marginBottom: 2,
  },
  groupItemActive: {
    backgroundColor: "rgba(139, 92, 246, 0.15)",
  },
  groupItemTextActive: {
    color: colors.accentPurple,
  },
  navItem: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
  },
  footer: {
    marginTop: "auto",
    paddingVertical: spacing.xl,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.md,
  },
});
