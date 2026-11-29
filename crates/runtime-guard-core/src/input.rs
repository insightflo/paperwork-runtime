use std::io::Read;

/// Read the JSON input either from the legacy stdin contract or from the
/// file-transport path used by the Node bridge. File transport avoids coupling
/// large payload writes to the child process's stdin pipe lifecycle.
pub(crate) fn read_input(args: &[String]) -> Result<String, String> {
    if args.len() >= 2 && args[1] == "--input-file" {
        if args.len() < 3 {
            return Err("input_file_missing_path: --input-file requires a path argument".to_string());
        }
        return std::fs::read_to_string(&args[2])
            .map_err(|error| format!("input_file_read: {error}"));
    }
    let mut input = String::new();
    std::io::stdin()
        .read_to_string(&mut input)
        .map(|_| input)
        .map_err(|error| format!("stdin_read: {error}"))
}
