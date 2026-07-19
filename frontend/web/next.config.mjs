/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "export",
  reactStrictMode: true,
  transpilePackages: ["@deep-space-alexandria/client"],
};

export default nextConfig;
