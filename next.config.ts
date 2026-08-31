import { withWorkflow } from "workflow/next";
import type { NextConfig } from "next";

const config: NextConfig = {
  experimental: { typedRoutes: true },
};

export default withWorkflow(config);
