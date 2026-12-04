prefix = ENV['RAILS_RELATIVE_URL_ROOT'].to_s.strip
if !prefix.empty? && prefix != '/'
  config.relative_url_root = prefix
  config.action_controller.relative_url_root = prefix
end
