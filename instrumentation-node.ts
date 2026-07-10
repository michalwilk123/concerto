// Actual Node-runtime boot logic for the instrumentation hook. Split out of
// instrumentation.ts (see that file's comment) so the top-level `node:*`
// imports pulled in transitively by recording-service.ts (child_process, fs,
// os) never get statically bundled into Next's edge compilation pass.
import { recordingService } from "@/lib/services/recording-service";

recordingService.ensureBackgroundJobsStarted();
