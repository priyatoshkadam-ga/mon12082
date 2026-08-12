/** @type {import('next').NextConfig} */
const nextConfig = {
  async headers() {
    return [
      {
        source: "/monitor.js",
        headers: [
          { key: "Access-Control-Allow-Origin", value: "*" },
          { key: "Cache-Control", value: "public, max-age=300" }
        ]
      },
      {
        source: "/api/ingest",
        headers: [{ key: "Access-Control-Allow-Origin", value: "*" }]
      }
    ];
  }
};

module.exports = nextConfig;
