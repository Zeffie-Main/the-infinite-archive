import { Icon } from "./icons.js";
import "./missing-picture.css";

const titles = { "not-downloaded": "Picture not downloaded yet", none: "No picture for this printing" };

/** The one mark for a card picture that cannot be shown; the surrounding box keeps the accessible name. */
export function MissingPicture({ reason }: { reason: keyof typeof titles }) {
  return (
    <span className="card-directory-image-unavailable" title={titles[reason]} aria-hidden="true">
      <Icon name="card-off" />
    </span>
  );
}
