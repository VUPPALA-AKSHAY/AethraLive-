import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("remove expired relay state", { minutes: 10 }, internal.state.cleanup, {});
export default crons;
