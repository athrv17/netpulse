-- CreateEnum
CREATE TYPE "AnomalyKind" AS ENUM ('LATENCY', 'ERROR_RATE', 'PACKET_LOSS');

-- CreateTable
CREATE TABLE "Anomaly" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "device_id" TEXT,
    "kind" "AnomalyKind" NOT NULL,
    "ts" TIMESTAMP(3) NOT NULL,
    "value" DOUBLE PRECISION NOT NULL,
    "mean" DOUBLE PRECISION NOT NULL,
    "stddev" DOUBLE PRECISION NOT NULL,
    "z" DOUBLE PRECISION NOT NULL,
    "summary" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Anomaly_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Anomaly_project_id_device_id_kind_ts_key" ON "Anomaly"("project_id", "device_id", "kind", "ts");

-- CreateIndex
CREATE INDEX "Anomaly_project_id_ts_idx" ON "Anomaly"("project_id", "ts" DESC);

-- CreateIndex
CREATE INDEX "Anomaly_device_id_ts_idx" ON "Anomaly"("device_id", "ts" DESC);

-- AddForeignKey
ALTER TABLE "Anomaly" ADD CONSTRAINT "Anomaly_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Anomaly" ADD CONSTRAINT "Anomaly_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;
