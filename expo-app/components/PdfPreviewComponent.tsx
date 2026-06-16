import { useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import Pdf from "react-native-pdf";
import { colors, spacing } from "@/constants/theme";
import { Typography } from "@/components/ui/Typography";

export default function PdfPreview({
  uri,
  authHeader,
}: {
  uri: string;
  authHeader: string;
}) {
  const [error, setError] = useState<string | null>(null);

  if (error) {
    return (
      <Typography variant="body" tone="danger" style={{ padding: spacing.lg }}>
        {error}
      </Typography>
    );
  }

  // react-native-pdf renders PDFs natively (PDFKit on iOS, PdfiumAndroid on
  // Android) and fetches the authenticated URL directly — unlike a WebView,
  // which has no built-in PDF renderer on Android and shows a blank page.
  return (
    <View style={styles.container}>
      <Pdf
        source={{ uri, headers: { Authorization: authHeader }, cache: true }}
        style={styles.pdf}
        renderActivityIndicator={() => (
          <ActivityIndicator color={colors.accentPurple} size="large" />
        )}
        onError={(e) =>
          setError(e instanceof Error ? e.message : "Failed to load PDF")
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  pdf: {
    flex: 1,
    width: "100%",
    backgroundColor: colors.bgPrimary,
  },
});
