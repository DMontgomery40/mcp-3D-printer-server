import { PrinterImplementation } from "../types.js";
import type { BambuImplementation } from "./bambu.js";
import type { ConfirmHardware } from "../safety/confirmation.js";
import type { PrintSafetyOptions } from "../safety/expected-peaks.js";
import axios from "axios";

/** Every adapter accepts trailing safety options on its print and heating mutations. */
export type GuardedPrinterImplementation = PrinterImplementation & {
  uploadFile(host: string, port: string, apiKey: string, filePath: string, filename: string, print: boolean, options?: PrintSafetyOptions): Promise<any>;
  startJob(host: string, port: string, apiKey: string, filename: string, options?: PrintSafetyOptions): Promise<any>;
  setTemperature(host: string, port: string, apiKey: string, component: string, temperature: unknown, options?: PrintSafetyOptions): Promise<any>;
};

export class PrinterFactory {
  private implementations = new Map<string, Promise<GuardedPrinterImplementation>>();
  private apiClient = axios.create({ timeout: 10000 });
  private readonly confirm?: ConfirmHardware;

  /** confirm is the human (MCP elicitation) confirmation for physical checks software cannot make, such as resuming a job that cannot be re-read. */
  constructor(confirm?: ConfirmHardware) {
    this.confirm = confirm;
  }

  async getImplementation(type: string): Promise<GuardedPrinterImplementation> {
    const key = type.toLowerCase();
    let pending = this.implementations.get(key);
    if (!pending) {
      pending = this.loadImplementation(key, type);
      this.implementations.set(key, pending);
      pending.catch(() => {
        if (this.implementations.get(key) === pending) {
          this.implementations.delete(key);
        }
      });
    }
    return pending;
  }

  private async loadImplementation(key: string, rawType: string): Promise<GuardedPrinterImplementation> {
    switch (key) {
      case "octoprint": {
        const { OctoPrintImplementation } = await import("./octoprint.js");
        return new OctoPrintImplementation(this.apiClient, this.confirm) as GuardedPrinterImplementation;
      }
      case "klipper": {
        const { KlipperImplementation } = await import("./klipper.js");
        return new KlipperImplementation(this.apiClient, this.confirm) as GuardedPrinterImplementation;
      }
      case "duet": {
        const { DuetImplementation } = await import("./duet.js");
        return new DuetImplementation(this.apiClient, this.confirm) as GuardedPrinterImplementation;
      }
      case "repetier": {
        const { RepetierImplementation } = await import("./repetier.js");
        return new RepetierImplementation(this.apiClient, this.confirm) as GuardedPrinterImplementation;
      }
      case "bambu": {
        const { BambuImplementation, defaultResumeStateDir } = await import("./bambu.js");
        return new BambuImplementation(this.apiClient, this.confirm, { resumeStateDir: defaultResumeStateDir() }) as GuardedPrinterImplementation;
      }
      case "prusa": {
        const { PrusaImplementation } = await import("./prusa.js");
        return new PrusaImplementation(this.apiClient, this.confirm) as GuardedPrinterImplementation;
      }
      case "creality": {
        const { CrealityImplementation } = await import("./creality.js");
        return new CrealityImplementation(this.apiClient, this.confirm) as GuardedPrinterImplementation;
      }
      default:
        throw new Error(`Unsupported printer type: ${rawType}`);
    }
  }

  async disconnectAll(): Promise<void> {
    // Disconnect only adapters that were actually loaded.
    const bambuPending = this.implementations.get("bambu");
    if (bambuPending) {
      const bambuImpl = await bambuPending.catch(() => undefined) as BambuImplementation | undefined;
      if (bambuImpl) {
        await bambuImpl.disconnectAll();
      }
    }
  }
}
