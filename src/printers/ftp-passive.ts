import type { Client } from "basic-ftp";
import { isLoopback } from "basic-ftp/dist/netUtils.js";
import { connectForPassiveTransfer, enterPassiveModeIPv6, parsePasvResponse } from "basic-ftp/dist/transfer.js";

type TransferStrategy = Client["prepareTransfer"];

/**
 * Some printers (the A1 mini) refuse EPSV and answer PASV with the unspecified
 * address 0.0.0.0, which basic-ftp 6 rejects as a different host. Read 0.0.0.0
 * as "the host already connected" and still refuse any other host, as basic-ftp does.
 */
const passiveIPv4ControlHost: TransferStrategy = async ftp => {
  const response = await ftp.request("PASV");
  const target = parsePasvResponse(response.message);
  const controlHost = ftp.socket.remoteAddress?.replace(/^::ffff:/i, "");
  if (!controlHost) throw new Error("Control socket is disconnected, can't get remote address.");
  if (target.host !== "0.0.0.0" && target.host !== controlHost && !(isLoopback(controlHost) && isLoopback(target.host)))
    throw new Error(`PASV returned a different host (${target.host}) than the printer (${controlHost}); refusing the data connection.`);
  await connectForPassiveTransfer(controlHost, target.port, ftp);
  return response;
};

/** Try EPSV first, then PASV, and keep whichever works for the rest of the session. */
export function acceptUnspecifiedPasvHost(client: Client): Client {
  client.prepareTransfer = async ftp => {
    try {
      const response = await enterPassiveModeIPv6(ftp);
      client.prepareTransfer = enterPassiveModeIPv6;
      return response;
    } catch (err) {
      if (ftp.closed) throw err;
      const response = await passiveIPv4ControlHost(ftp);
      client.prepareTransfer = passiveIPv4ControlHost;
      return response;
    }
  };
  return client;
}
