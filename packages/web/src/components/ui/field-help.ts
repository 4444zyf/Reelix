import { createContext, useContext } from "react";

/**
 * The id of the help text of the settings row a control sits in, so the control names it as its description
 * (`aria-describedby`) and a screen reader reads the help when the control is reached.
 */
export const FieldHelp = createContext<string | undefined>(undefined);
export const useFieldHelp = () => useContext(FieldHelp);
