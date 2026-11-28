-- CreateEnum
CREATE TYPE "DeviceType" AS ENUM ('SWITCH', 'AP', 'SERVER');

-- CreateEnum
CREATE TYPE "SnmpVersion" AS ENUM ('V1', 'V2C', 'V3');

-- CreateTable
CREATE TABLE "Device" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "snmp_version" "SnmpVersion" NOT NULL DEFAULT 'V2C',
    "snmp_port" INTEGER NOT NULL DEFAULT 161,
    "snmp_secret_encrypted" TEXT NOT NULL,
    "type" "DeviceType" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "poll_interval_seconds" INTEGER NOT NULL DEFAULT 30,
    "latency_tcp_port" INTEGER,
    "next_poll_at" TIMESTAMP(3),
    "lease_owner" TEXT,
    "lease_expires_at" TIMESTAMP(3),
    "last_sample_at" TIMESTAMP(3),
    "last_reachable" BOOLEAN,
    "last_latency_ms" DOUBLE PRECISION,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "Device_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeviceSample" (
    "id" BIGSERIAL NOT NULL,
    "device_id" TEXT NOT NULL,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reachable" BOOLEAN NOT NULL,
    "uptime_seconds" BIGINT,
    "if_oper_status" JSONB,
    "latency_ms" DOUBLE PRECISION,
    "packet_loss_pct" DOUBLE PRECISION,
    "error" TEXT,

    CONSTRAINT "DeviceSample_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Device_project_id_deleted_at_idx" ON "Device"("project_id", "deleted_at");

-- CreateIndex
CREATE INDEX "Device_enabled_next_poll_at_idx" ON "Device"("enabled", "next_poll_at");

-- CreateIndex
CREATE UNIQUE INDEX "Device_project_id_host_snmp_port_key" ON "Device"("project_id", "host", "snmp_port");

-- CreateIndex
CREATE UNIQUE INDEX "DeviceSample_device_id_ts_key" ON "DeviceSample"("device_id", "ts");

-- CreateIndex
CREATE INDEX "DeviceSample_device_id_ts_idx" ON "DeviceSample"("device_id", "ts" DESC);

-- CreateIndex
CREATE INDEX "DeviceSample_ts_idx" ON "DeviceSample"("ts");

-- AddForeignKey
ALTER TABLE "Device" ADD CONSTRAINT "Device_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeviceSample" ADD CONSTRAINT "DeviceSample_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;
