/** The dossier is not what the engine left (spec 5.1, H6): a policy failure, never retried, never repaired in silence. */
export class DossierTampered extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DossierTampered";
  }
}
