import { withWorkflow } from "workflow/next";
import type { NextConfig } from "next";

const config: NextConfig = {
  typedRoutes: true,
};

export default withWorkflow(config);
