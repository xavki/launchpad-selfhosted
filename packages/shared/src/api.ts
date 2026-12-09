// Formato común de error de la API, para que el panel pueda mostrar mensajes coherentes.
export interface ApiError {
  error: string;
  message: string;
  issues?: { path: string; message: string }[];
}
